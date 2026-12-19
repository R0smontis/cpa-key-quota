package main

import (
	"database/sql"
	_ "embed"
	"encoding/json"
	"fmt"
	"log"
	"net/url"
	"os"
	"strings"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

//go:embed history.sql
var historySchema string

const historyWindow = 30 * 24 * time.Hour
const pageSize = 50

type historicalAmount struct {
	Cost     float64 `json:"cost"`
	Unpriced int64   `json:"unpriced"`
}

type history struct {
	db       *sql.DB
	imported map[string]historicalAmount
}

func openHistory(path string) (*history, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = f.Close(); err != nil {
		return nil, err
	}
	u := url.URL{Scheme: "file", Path: path}
	db, err := sql.Open("sqlite3", u.String()+"?_journal_mode=WAL&_synchronous=NORMAL&_busy_timeout=3000&_secure_delete=on")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	h := &history{db: db, imported: map[string]historicalAmount{}}
	if err = h.init(); err != nil {
		db.Close()
		return nil, err
	}
	return h, nil
}

func (h *history) init() error {
	if _, err := h.db.Exec(historySchema); err != nil {
		return err
	}
	if err := h.purge(time.Now()); err != nil {
		return err
	}
	rows, err := h.db.Query("SELECT scope,sum(cost),sum(unpriced) FROM backfill GROUP BY scope")
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var scope string
		var amt historicalAmount
		if err := rows.Scan(&scope, &amt.Cost, &amt.Unpriced); err != nil {
			return err
		}
		h.imported[scope] = amt
	}
	return rows.Err()
}

func (h *history) purge(now time.Time) error {
	_, err := h.db.Exec("DELETE FROM calls WHERE at_ms < ?", now.Add(-historyWindow).UnixMilli())
	return err
}

// No HTTP bodies, credentials, account filenames, or headers are persisted here.
func (h *history) add(scope string, r usageRecord, q quote, u Usage, at time.Time) {
	if at.Before(time.Now().Add(-historyWindow)) {
		return
	}
	_, err := h.db.Exec(`INSERT INTO calls(at_ms,scope,channel,provider,model,upstream,input,output,cache_read,cache_write,failed,latency_ms,cost,source)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, at.UnixMilli(), scope, q.Channel, r.Provider, q.Model, q.Upstream, u.Input, u.Output, u.CacheRead, u.CacheWrite, r.Failed, r.Latency.Milliseconds(), q.Cost, q.Source)
	if err != nil {
		log.Printf("key-quota: write call history: %v", err)
	}
}

type historyFilter struct {
	Scope  string `json:"scope"`
	Query  string `json:"query"`
	Status string `json:"status"`
	Offset int    `json:"offset"`
}

type callView struct {
	At       int64    `json:"at_ms"`
	Scope    string   `json:"scope"`
	Channel  string   `json:"channel"`
	Provider string   `json:"provider"`
	Model    string   `json:"model"`
	Upstream string   `json:"upstream"`
	Input    int64    `json:"input"`
	Output   int64    `json:"output"`
	Read     int64    `json:"cache_read"`
	Write    int64    `json:"cache_write"`
	Failed   bool     `json:"failed"`
	Latency  int64    `json:"latency_ms"`
	Cost     *float64 `json:"cost"`
	Source   string   `json:"source"`
}

func handleHistory(s *store, body []byte) ([]byte, error) {
	var f historyFilter
	if json.Unmarshal(body, &f) != nil || f.Offset < 0 || (f.Scope != "" && !scopeRE.MatchString(f.Scope)) || len(f.Query) > 512 {
		return jsonResponse(400, errBody("无效的查询条件"))
	}
	filter := "at_ms >= ?"
	args := []any{time.Now().Add(-historyWindow).UnixMilli()}
	if f.Scope != "" {
		filter += " AND scope=?"
		args = append(args, f.Scope)
	}
	if q := strings.ToLower(strings.TrimSpace(f.Query)); q != "" {
		filter += " AND instr(lower(provider || ' ' || model || ' ' || upstream),?)>0"
		args = append(args, q)
	}
	switch f.Status {
	case "":
	case "failed":
		filter += " AND failed=1"
	case "unpriced":
		filter += " AND cost IS NULL AND failed=0"
	case "priced":
		filter += " AND cost IS NOT NULL"
	default:
		return jsonResponse(400, errBody("无效的计价状态"))
	}
	result, err := s.history.query(filter, args, f.Offset)
	if err != nil {
		log.Printf("key-quota: read history: %v", err)
		return jsonResponse(500, errBody("读取调用明细失败"))
	}
	return jsonResponse(200, result)
}

func (h *history) query(filter string, args []any, offset int) (map[string]any, error) {
	tx, err := h.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var n, unknown, failed int64
	var total float64
	err = tx.QueryRow(`SELECT count(*),coalesce(sum(cost),0),count(*) FILTER(WHERE cost IS NULL AND failed=0),count(*) FILTER(WHERE failed=1) FROM calls WHERE `+filter, args...).Scan(&n, &total, &unknown, &failed)
	if err != nil {
		return nil, err
	}
	rows, err := tx.Query(`SELECT at_ms,scope,channel,provider,model,upstream,input,output,cache_read,cache_write,failed,latency_ms,cost,source FROM calls WHERE `+filter+" ORDER BY at_ms DESC,id DESC LIMIT ? OFFSET ?", append(args, pageSize, offset)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]callView, 0, pageSize)
	for rows.Next() {
		var r callView
		if err := rows.Scan(&r.At, &r.Scope, &r.Channel, &r.Provider, &r.Model, &r.Upstream, &r.Input, &r.Output, &r.Read, &r.Write, &r.Failed, &r.Latency, &r.Cost, &r.Source); err != nil {
			return nil, fmt.Errorf("scan call: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return map[string]any{"calls": out, "count": n, "unpriced": unknown, "failed": failed, "cost": total, "page_size": pageSize}, nil
}
