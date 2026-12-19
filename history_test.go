package main

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestHistoryPagingExpiryAndRedaction(t *testing.T) {
	s := newTestStore(t)
	now := time.Now()
	rec := usageRecord{Provider: "test", AuthID: "private-account", APIKey: "private-key", Latency: 12 * time.Millisecond}
	q := rec.observation("sample", now)
	for i := 0; i < 51; i++ {
		s.history.add(keyA, rec, q, Usage{Input: 4}, now)
	}
	rec.Failed = true
	s.history.add(keyB, rec, q, Usage{}, now)
	s.history.add(keyB, rec, q, Usage{}, now.Add(-historyWindow-time.Hour))
	read := func(body string, status int) map[string]any {
		t.Helper()
		raw, err := handleHistory(s, []byte(body))
		if err != nil {
			t.Fatal(err)
		}
		var resp struct{ Result managementResponse }
		if err = json.Unmarshal(raw, &resp); err != nil || resp.Result.StatusCode != status {
			t.Fatalf("response %s", raw)
		}
		if strings.Contains(string(resp.Result.Body), "private-") {
			t.Fatal("credential leaked")
		}
		var result map[string]any
		if err = json.Unmarshal(resp.Result.Body, &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	first := read("{}", 200)
	if first["count"] != float64(52) || len(first["calls"].([]any)) != 50 || first["failed"] != float64(1) || first["unpriced"] != float64(51) {
		t.Fatal("incorrect summary")
	}
	page := read(`{"offset":50,"scope":"`+keyA+`","query":"SAMPLE","status":"unpriced"}`, 200)
	if len(page["calls"].([]any)) != 1 || page["cost"] != float64(0) {
		t.Fatal("paging")
	}
	read(`{"offset":-1}`, 400)
	read(`{"scope":"x"}`, 400)
	read(`{"status":"xyz"}`, 400)
	if err := s.history.purge(now.Add(historyWindow + time.Minute)); err != nil {
		t.Fatal(err)
	}
	if read("{}", 200)["count"] != float64(0) {
		t.Fatal("expired history not deleted")
	}
}

func TestHistoryBackfillIsNotAQuotaDebit(t *testing.T) {
	path := filepath.Join(t.TempDir(), stateFile)
	s, err := openStore(path, shanghai)
	if err != nil {
		t.Fatal(err)
	}
	mustConfig(t, s, Config{Default: &Policy{Limits: []Limit{{ID: "usd", Metric: MetricCost, Window: WindowTotal, Max: 1}}}})
	_, err = s.history.db.Exec("INSERT INTO backfill VALUES(?,?,?,?,?,?,?,?)", keyA, "p", "m", 3, 2, 1, 0, 2.75)
	if err != nil {
		t.Fatal(err)
	}
	s.close()
	for i := 0; i < 2; i++ {
		s, err = openStore(path, shanghai)
		if err != nil {
			t.Fatal(err)
		}
		_, _, views := s.snapshot([]string{keyA})
		v := views[keyA]
		if v.Totals.Cost != 2.75 || v.Totals.Unpriced != 1 || v.Limits[0].Used != 0 || !s.admit(keyA, "m", "", time.Now()).Allowed {
			t.Fatal("backfill duplicated or used active quota")
		}
		s.close()
	}
}
