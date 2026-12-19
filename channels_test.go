package main

import (
	"encoding/json"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestChannelGuardAndRequestCounting(t *testing.T) {
	s := newTestStore(t)
	global.s.Store(s)
	defer global.s.Store(nil)
	ids := []string{channelID("codex-1"), channelID("claude-1")}
	p := Policy{AllowChannels: &ids, Limits: []Limit{{ID: "daily", Window: WindowTotal, Metric: MetricRequests, Max: 1}}}
	mustConfig(t, s, Config{Default: &p})
	invoke := func(method, id, rid string) map[string]any {
		t.Helper()
		raw, _ := json.Marshal(interceptRequest{RequestID: rid, CallerScope: keyA, RequestedModel: "m", Metadata: requestMetadata{AuthID: id}})
		resp, err := handleMethod(method, raw)
		if err != nil {
			t.Fatal(err)
		}
		var env struct{ Result map[string]any }
		if err = json.Unmarshal(resp, &env); err != nil {
			t.Fatal(err)
		}
		return env.Result
	}
	for _, id := range []string{"codex-2", "", "claude-2"} {
		if invoke("request.intercept_after", id, "denied")["StatusCode"] != float64(403) {
			t.Fatal("unauthorized credential allowed")
		}
	}
	for _, id := range []string{"codex-1", "claude-1"} {
		if invoke("request.intercept_after", id, "same")["Terminate"] == true {
			t.Fatal("allowed retry rejected")
		}
	}
	if invoke("request.intercept_after", "codex-1", "new")["StatusCode"] != float64(429) {
		t.Fatal("quota bypassed")
	}
	empty := []string{}
	mustConfig(t, s, Config{Policies: map[string]Policy{keyA: {AllowChannels: &empty}}})
	data, _ := os.ReadFile(s.path)
	if !strings.Contains(string(data), `"allow_channels":[]`) {
		t.Fatal("deny-all lost during persistence")
	}
	if invoke("request.intercept_before", "", "any")["StatusCode"] != float64(403) {
		t.Fatal("empty list failed open")
	}
	if (&Policy{AllowChannels: &[]string{" "}}).allowsChannel("other") {
		t.Fatal("unexpected account")
	}
	invalid := Config{Default: &Policy{AllowChannels: &[]string{""}}}
	if invalid.normalize() == nil {
		t.Fatal("empty identifier accepted")
	}
}

func TestPriceSources(t *testing.T) {
	r := usageRecord{AuthID: "A", Model: "upstream", ResponseHeaders: http.Header{"x-input-price-per-1m-usd": {"5"}, "X-Output-Price-Per-1M-USD": {"10"}}}
	rules := []PriceRule{{Pattern: "alias", Input: 6, Output: 3}, {Channel: channelID("A"), Pattern: "*", Input: 3, Output: 1}}
	check := func(u Usage, rules []PriceRule, source string, cost float64) {
		t.Helper()
		q := r.observation("alias", t0)
		q.settle(rules, u)
		if q.Source != source || (q.Cost == nil) != (source == "unpriced") || q.Cost != nil && math.Abs(*q.Cost-cost) > 1e-12 {
			t.Fatalf("%s: %+v", source, q)
		}
	}
	u := Usage{Input: 1e6, Output: 1e6}
	check(u, rules, "upstream", 15)
	check(Usage{Input: 100, CacheRead: 1}, nil, "unpriced", 0)
	r.ResponseHeaders.Set("X-LiteLLM-Response-Cost", "0.0007")
	check(u, rules, "total", .0007)
	r.ResponseHeaders.Set("X-LiteLLM-Response-Cost", "0")
	check(u, rules, "total", 0)
	for _, bad := range []string{"NaN", "-1", "Inf", "", "1e300"} {
		r.ResponseHeaders = http.Header{}
		r.ResponseHeaders.Set("X-Request-Cost-USD", bad)
		check(u, nil, "unpriced", 0)
	}
	check(u, rules, "manual", 4)
	r.AuthID = "B"
	check(u, rules, "manual", 9)
	check(u, rules[1:], "unpriced", 0)
}

func TestSettlementPersistenceAndLateStream(t *testing.T) {
	s := newTestStore(t)
	mustConfig(t, s, Config{Default: &Policy{Limits: []Limit{{ID: "usd", Window: WindowDay, Metric: MetricCost, Max: 1}}}})
	now := time.Now()
	usd := 1.0
	q := quote{Channel: channelID("A"), Model: "m", Source: "total", Cost: &usd, At: now.Unix()}
	s.settleUsage(keyA, q, Usage{Input: 100}, now)
	s.settleUsage(keyA, q, Usage{Input: 1}, now.Add(-25*time.Hour))
	s.settleUsage(keyA, quote{Channel: channelID("B"), Model: "m", Source: "unpriced"}, Usage{Input: 3}, now)
	if s.admit(keyA, "m", "new", now).Allowed {
		t.Fatal("late event reset current window")
	}
	s.flush()
	other, err := openStore(s.path, shanghai)
	if err != nil {
		t.Fatal(err)
	}
	defer other.close()
	_, _, views := other.snapshot([]string{keyA})
	tot := views[keyA].Totals
	if len(other.observations()) != 2 || tot.Cost != 2 || tot.Unpriced != 1 || tot.Tokens != 104 || views[keyA].Limits[0].Used != 1 {
		t.Fatalf("%+v", views)
	}
}

func TestPolicyPersistenceFailureKeepsRestriction(t *testing.T) {
	s := newTestStore(t)
	mustConfig(t, s, Config{Default: &Policy{AllowChannels: &[]string{}}})
	s.path = filepath.Join(t.TempDir(), "missing", "no-state")
	if _, err := s.replaceConfig(Config{}, -1); err == nil {
		t.Fatal("write unexpectedly worked")
	}
	if s.cfg.Load().cfg.Default.allowsChannel("any") {
		t.Fatal("uncommitted change published")
	}
}
