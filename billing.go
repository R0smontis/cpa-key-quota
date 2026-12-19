package main

import (
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

// A quote is an observation, never a prediction for a later request.
// Nil prices are unknown. A quoted zero is a real rate.
type quote struct {
	Channel  string   `json:"channel"`
	Model    string   `json:"model"`
	Upstream string   `json:"upstream"`
	Tier     string   `json:"tier,omitempty"`
	Source   string   `json:"source"`
	Input    *float64 `json:"input,omitempty"`
	Output   *float64 `json:"output,omitempty"`
	Read     *float64 `json:"cache_read,omitempty"`
	Write    *float64 `json:"cache_write,omitempty"`
	Cost     *float64 `json:"cost,omitempty"`
	At       int64    `json:"at"`
}

func number(h http.Header, key string) *float64 {
	vals := h.Values(key)
	if len(vals) != 1 {
		return nil
	}
	n, err := strconv.ParseFloat(strings.TrimSpace(vals[0]), 64)
	if err != nil || math.IsNaN(n) || math.IsInf(n, 0) || n < 0 || n > 1e15 {
		return nil
	}
	return &n
}

func (r usageRecord) observation(model string, at time.Time) quote {
	tier := r.ResponseServiceTier
	if tier == "" {
		tier = r.EffectiveServiceTier
	}
	if tier == "" {
		tier = r.ServiceTier
	}
	q := quote{Channel: channelID(r.AuthID), Model: model, Upstream: r.Model, Tier: tier, At: at.Unix(), Source: "unpriced"}
	if r.Failed {
		return q
	}
	h := http.Header{}
	for k, v := range r.ResponseHeaders {
		k = http.CanonicalHeaderKey(k)
		h[k] = append(h[k], v...)
	}
	q.Input = number(h, "X-Input-Price-Per-1M-USD")
	q.Output = number(h, "X-Output-Price-Per-1M-USD")
	q.Read = number(h, "X-Cache-Read-Price-Per-1M-USD")
	q.Write = number(h, "X-Cache-Write-Price-Per-1M-USD")
	for _, name := range []string{"X-LiteLLM-Response-Cost", "X-Request-Cost-USD"} {
		if v := number(h, name); v != nil {
			q.Cost = v
			break
		}
	}
	for _, m := range r.Detail.Measurements {
		if q.Cost == nil && (m.Name == "cost" || strings.HasSuffix(m.Name, ":cost")) && strings.EqualFold(m.Unit, "USD") && m.Value != nil && *m.Value >= 0 && *m.Value <= 1e15 {
			q.Cost = m.Value
		}
	}
	return q
}

func (q *quote) settle(rules []PriceRule, u Usage) {
	if q.Cost != nil {
		q.Source = "total"
		return
	}
	total := 0.0
	complete := true
	for i, rate := range []*float64{q.Input, q.Output, q.Read, q.Write} {
		n := [4]int64{u.Input, u.Output, u.CacheRead, u.CacheWrite}[i]
		if n == 0 {
			continue
		}
		if rate == nil {
			complete = false
			break
		}
		total += float64(n) * (*rate)
	}
	if complete && u.Tokens() > 0 {
		total /= 1e6
		q.Cost = &total
		q.Source = "upstream"
		return
	}
	if rule, ok := channelPrice(rules, q.Model, q.Channel); ok {
		cost := rule.cost(u)
		q.Cost = &cost
		q.Source = "manual"
	}
}

const maxQuotes = 2048

func (s *store) rememberQuote(q quote) {
	if q.Channel == "" || q.Model == "" || len(q.Model)+len(q.Upstream)+len(q.Tier) > 1024 {
		return
	}
	key := strings.Join([]string{q.Channel, q.Model, q.Upstream, q.Tier}, "\x00")
	if prev, ok := s.quotes[key]; ok {
		if prev.At > q.At {
			return
		}
	} else if len(s.quotes) >= maxQuotes {
		var oldest string
		for k, v := range s.quotes {
			if oldest == "" || v.At < s.quotes[oldest].At {
				oldest = k
			}
		}
		delete(s.quotes, oldest)
	}
	s.quotes[key] = q
}

func (s *store) observations() []quote {
	s.mu.Lock()
	out := make([]quote, 0, len(s.quotes))
	for _, q := range s.quotes {
		out = append(out, q)
	}
	s.mu.Unlock()
	sort.Slice(out, func(i, j int) bool { return out[i].At > out[j].At })
	return out
}
