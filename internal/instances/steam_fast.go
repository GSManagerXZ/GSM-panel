package instances

import (
	"context"
	"strconv"
	"sync"
	"time"

	market "github.com/GSManagerXZ/GSM-panel/internal/gamedeployments"
	"github.com/GSManagerXZ/GSM-panel/internal/steampics"
)

const (
	fastBudget   = 8 * time.Second
	fastStaleTTL = time.Hour
)

type SteamBranchFastFetcher interface {
	FetchApps(context.Context, []uint32) (map[uint32]steampics.AppBranches, error)
}

type fastBranches struct {
	fetcher                 SteamBranchFastFetcher
	mu                      sync.Mutex
	entries                 map[uint32]fastEntry
	flights                 map[uint32]*fastFlight
	nextPrefetch, nextPrune time.Time
}
type fastEntry struct {
	app                                steampics.AppBranches
	freshUntil, staleUntil, retryAfter time.Time
}
type fastFlight struct {
	done        chan struct{}
	app         steampics.AppBranches
	invalidated bool
}

// SetSteamBranchFastFetcher is called during startup, before serving requests.
func (s *Service) SetSteamBranchFastFetcher(f SteamBranchFastFetcher) {
	if f == nil {
		s.steamBranchFast = nil
		return
	}
	s.steamBranchFast = &fastBranches{fetcher: f, entries: make(map[uint32]fastEntry), flights: make(map[uint32]*fastFlight)}
}

// reserve is called under mu, including for each member of a prefetch batch.
func (f *fastBranches) reserve(id uint32) (*fastFlight, bool) {
	if flight := f.flights[id]; flight != nil {
		return flight, false
	}
	flight := &fastFlight{done: make(chan struct{})}
	f.flights[id] = flight
	return flight, true
}

func (s *Service) fastSteamBranches(ctx context.Context, nodeID, appID string, refresh bool) (SteamBranchesView, bool) {
	n, _ := strconv.ParseUint(appID, 10, 32)
	id := uint32(n)
	f := s.steamBranchFast
	now := s.now()
	f.mu.Lock()
	e := f.entries[id]
	cached := !refresh && now.Before(e.staleUntil)
	app := e.app
	if refresh || (!now.Before(e.freshUntil) && !now.Before(e.retryAfter)) {
		flight, start := f.reserve(id)
		f.mu.Unlock()
		if start {
			go s.fetchFast([]uint32{id}, fastBudget)
		}
		if !cached {
			timer := time.NewTimer(fastBudget)
			defer timer.Stop()
			select {
			case <-ctx.Done():
				return SteamBranchesView{}, false
			case <-timer.C:
				if s.logger != nil {
					s.logger.Debug("Steam CM 查询超时，回退节点", "appId", id)
				}
				return SteamBranchesView{}, false
			case <-flight.done:
				app = flight.app
			}
		}
	} else {
		f.mu.Unlock()
		if !cached {
			return SteamBranchesView{}, false
		}
	}
	if app.Unknown || app.AnonymousDenied {
		return SteamBranchesView{}, false
	}
	view := SteamBranchesView{NodeID: nodeID, AppID: appID, Supported: true, Available: true, Cached: cached, PublicBuildID: app.PublicBuildID}
	for _, b := range app.Branches {
		view.Branches = append(view.Branches, SteamBranchItem(b))
	}
	return cloneSteamBranchesView(view), true
}

// A node refresh may finish while the timed-out CM request is still running.
func (f *fastBranches) invalidate(appID string, now time.Time) {
	n, _ := strconv.ParseUint(appID, 10, 32)
	id := uint32(n)
	f.mu.Lock()
	defer f.mu.Unlock()
	retryAfter := f.entries[id].retryAfter
	if flight := f.flights[id]; flight != nil {
		flight.invalidated = true
		retryAfter = now.Add(steamBranchesErrorCacheTTL)
	}
	if now.Before(retryAfter) {
		f.entries[id] = fastEntry{retryAfter: retryAfter}
	} else {
		delete(f.entries, id)
	}
}

func (s *Service) fetchFast(ids []uint32, budget time.Duration) {
	ctx, cancel := context.WithTimeout(context.Background(), budget)
	defer cancel()
	f := s.steamBranchFast
	apps, err := f.fetcher.FetchApps(ctx, ids)
	now := s.now()
	f.mu.Lock()
	defer f.mu.Unlock()
	if !now.Before(f.nextPrune) {
		for id, e := range f.entries {
			if !now.Before(e.staleUntil) && !now.Before(e.retryAfter) {
				delete(f.entries, id)
			}
		}
		f.nextPrune = now.Add(steamBranchesCachePruneInterval)
	}
	for _, id := range ids {
		app, ok := apps[id]
		flight := f.flights[id]
		if !ok || app.Unknown || app.AnonymousDenied || flight.invalidated {
			app = steampics.AppBranches{Unknown: true}
			if s.logger != nil {
				s.logger.Debug("Steam CM 无可用分支数据", "appId", id, "error", err)
			}
			// A failed background refresh must not evict a usable stale value.
			e := f.entries[id]
			e.retryAfter = now.Add(steamBranchesErrorCacheTTL)
			f.entries[id] = e
		} else {
			f.entries[id] = fastEntry{app: app, freshUntil: now.Add(steamBranchesCacheTTL), staleUntil: now.Add(fastStaleTTL)}
		}
		flight.app = app
		delete(f.flights, id)
		close(flight.done)
	}
}

func (s *Service) prefetchSteamCatalogBranches(games []market.Game) {
	f := s.steamBranchFast
	now := s.now()
	f.mu.Lock()
	if now.Before(f.nextPrefetch) {
		f.mu.Unlock()
		return
	}
	f.nextPrefetch = now.Add(steamBranchesCacheTTL)
	f.mu.Unlock()
	go func() {
		var ids []uint32
		f.mu.Lock()
		for _, g := range games {
			n, err := strconv.ParseUint(g.AppID, 10, 32)
			id := uint32(n)
			e := f.entries[id]
			if err != nil || id == 0 || now.Before(e.freshUntil) || now.Before(e.retryAfter) {
				continue
			}
			if _, start := f.reserve(id); start {
				ids = append(ids, id)
			}
		}
		f.mu.Unlock()
		if len(ids) > 0 {
			s.fetchFast(ids, 15*time.Second)
		}
	}()
}
