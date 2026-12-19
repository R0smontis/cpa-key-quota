package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"strings"
)

// Keep credential filenames (often email addresses) and API-key material
// out of both the policy document and the browser.
func channelID(id string) string {
	if id == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("key-quota:channel:v1\x00" + id))
	return hex.EncodeToString(sum[:])
}

type channel struct {
	ID       string   `json:"id"`
	Provider string   `json:"provider"`
	Account  string   `json:"account"`
	Models   []string `json:"models"`
	Disabled bool     `json:"disabled,omitempty"`
}

var hostQuery func(string, any) error

func channels() ([]channel, error) {
	if hostQuery == nil {
		return nil, errors.New("CPA 渠道目录不可用")
	}
	var catalog struct {
		Credentials []struct {
			ID, Provider string
			Index        string `json:"auth_index"`
			Models       []string
		}
	}
	if err := hostQuery("host.auth.models", &catalog); err != nil {
		return nil, err
	}
	type account struct {
		ID, Email string
		Disabled  bool
	}
	var list struct{ Files []account }
	byID := map[string]account{}
	if hostQuery("host.auth.list", &list) == nil {
		for _, a := range list.Files {
			byID[a.ID] = a
		}
	}
	result := make([]channel, 0, len(catalog.Credentials))
	for _, c := range catalog.Credentials {
		if c.ID == "" {
			continue
		}
		a := byID[c.ID]
		label := c.Index
		if label == "" {
			label = channelID(c.ID)
		}
		label = "#" + label[:min(8, len(label))]
		if user, domain, ok := strings.Cut(a.Email, "@"); ok && len(user) > 0 {
			r := []rune(user)
			label = string(r[:min(2, len(r))]) + "•••@" + domain + " · " + label
		}
		// Config-defined credentials may have no email. Show the common
		// model prefix so operators can identify a named upstream.
		if len(c.Models) > 0 {
			if prefix, _, ok := strings.Cut(c.Models[0], "/"); ok && prefix != "" && prefix != c.Provider {
				shared := true
				for _, m := range c.Models {
					if !strings.HasPrefix(m, prefix+"/") {
						shared = false
						break
					}
				}
				if shared {
					label = prefix + " · " + label
				}
			}
		}
		sort.Strings(c.Models)
		result = append(result, channel{channelID(c.ID), c.Provider, label, slices.Compact(c.Models), a.Disabled})
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].Provider != result[j].Provider {
			return result[i].Provider < result[j].Provider
		}
		return result[i].Account < result[j].Account
	})
	return result, nil
}

type requestMetadata struct {
	CallerScope string `json:"caller_scope"`
	AuthID      string `json:"selected_auth_id"`
}

func (p *Policy) allowsChannel(id string) bool {
	return p == nil || p.AllowChannels == nil || slices.Contains(*p.AllowChannels, channelID(id))
}

func pickChannel(raw []byte) ([]byte, error) {
	s := global.get()
	if s == nil {
		return okNoop, nil
	}
	var req struct {
		Options    struct{ Metadata requestMetadata }
		Candidates []struct{ ID string }
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, err
	}
	scope := req.Options.Metadata.CallerScope
	if !scopeRE.MatchString(scope) {
		return okNoop, nil
	}
	p, _ := s.cfg.Load().policyFor(scope)
	if p == nil || p.AllowChannels == nil {
		return okNoop, nil
	}
	var excluded []string
	for _, c := range req.Candidates {
		if !p.allowsChannel(c.ID) {
			excluded = append(excluded, c.ID)
		}
	}
	if len(excluded) == len(req.Candidates) {
		return okEnvelope(map[string]any{"Handled": true, "Reject": true, "RejectHTTPStatus": 403, "RejectCode": "channel_not_allowed", "RejectReason": "no permitted upstream account available for this API key"})
	}
	if len(excluded) == 0 {
		return okNoop, nil
	}
	// Let CPA apply priority, session affinity and its configured balancing strategy.
	return okEnvelope(map[string]any{"Handled": false, "ExcludeCandidates": excluded})
}
