package steampics

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type Options struct {
	HTTPClient  *http.Client
	DialContext func(context.Context, string, string) (net.Conn, error)
}
type Client struct {
	directory *http.Client
	transport *http.Transport
	ctx       context.Context
	cancel    context.CancelFunc
	gate      chan struct{}
	conn      *session
	timer     *time.Timer
	last      time.Time

	mu            sync.Mutex
	servers       []endpoint
	nextDiscovery time.Time
}

func NewClient(opts Options) *Client {
	ctx, cancel := context.WithCancel(context.Background())
	if opts.HTTPClient == nil {
		opts.HTTPClient = http.DefaultClient
	}
	tr := &http.Transport{DialContext: opts.DialContext}
	if opts.DialContext == nil {
		tr.Proxy = http.ProxyFromEnvironment
	}
	return &Client{directory: opts.HTTPClient, transport: tr, ctx: ctx, cancel: cancel, gate: make(chan struct{}, 1)}
}

func (c *Client) Close() {
	c.cancel()
	c.gate <- struct{}{}
	c.drop()
	<-c.gate
}
func (c *Client) drop() {
	if c.timer != nil {
		c.timer.Stop()
		c.timer = nil
	}
	if c.conn != nil {
		c.conn.ws.CloseNow()
		c.conn = nil
	}
}

const idle = 3 * time.Minute

// Both the heartbeat and callers take the same gate. Every release after a
// query re-arms the timer, so a busy gate can safely skip a tick.
func (c *Client) schedule() {
	if c.timer != nil {
		c.timer.Stop()
	}
	c.timer = time.AfterFunc(min(c.conn.interval, time.Until(c.last.Add(idle))), func() {
		select {
		case c.gate <- struct{}{}:
		default:
			return
		}
		defer func() { <-c.gate }()
		if c.conn == nil {
			return
		}
		if time.Since(c.last) >= idle || c.ctx.Err() != nil {
			c.drop()
			return
		}
		ctx, cancel := context.WithTimeout(c.ctx, 3*time.Second)
		defer cancel()
		if err := c.conn.send(ctx, heartbeat, 0, nil); err != nil {
			c.drop()
			return
		}
		c.schedule()
	})
}
func (c *Client) FetchApps(ctx context.Context, ids []uint32) (map[uint32]AppBranches, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(c.ctx, cancel)
	defer stop()
	select {
	case c.gate <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	defer func() { <-c.gate }()
	if c.ctx.Err() != nil {
		return nil, c.ctx.Err()
	}
	out := make(map[uint32]AppBranches)
	var err error
	retries := 1
	for batch := range slices.Chunk(ids, 32) {
		for {
			if c.conn == nil {
				c.conn, err = c.connect(ctx)
			}
			if err == nil {
				batchOut := make(map[uint32]AppBranches, len(batch))
				err = c.conn.batch(ctx, batch, batchOut)
				if err == nil {
					maps.Copy(out, batchOut)
					break
				}
			}
			c.drop()
			if retries == 0 || ctx.Err() != nil {
				return out, err
			}
			retries--
		}
	}
	if c.conn != nil {
		c.last = time.Now()
		c.schedule()
	}
	return out, nil
}

type endpoint struct {
	Host string `json:"endpoint"`
	DC   string `json:"dc"`
	Type string `json:"type"`
}

var seeds = []endpoint{
	{"cmp1-hkg1.steamserver.net:443", "hkg1", "websockets"},
	{"cmp1-seo1.steamserver.net:443", "seo1", "websockets"},
	{"cmp1-sea1.steamserver.net:443", "sea1", "websockets"},
	{"cmp2-hkg1.steamserver.net:443", "hkg1", "websockets"},
	{"cmp2-seo1.steamserver.net:443", "seo1", "websockets"},
	{"cmp1-sgp1.steamserver.net:443", "sgp1", "websockets"},
}

func (c *Client) endpoints() []endpoint {
	c.mu.Lock()
	defer c.mu.Unlock()
	if time.Now().After(c.nextDiscovery) {
		c.nextDiscovery = time.Now().Add(time.Minute)
		go c.discover()
	}
	if len(c.servers) > 0 {
		return c.servers
	}
	return seeds
}
func (c *Client) discover() {
	ctx, cancel := context.WithTimeout(c.ctx, 4*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", "https://api.steampowered.com/ISteamDirectory/GetCMListForConnect/v1/?cellid=0&format=json", nil)
	if err != nil {
		return
	}
	resp, err := c.directory.Do(req)
	if err != nil {
		return
	}
	defer resp.Body.Close()
	var data struct {
		Response struct {
			Servers []endpoint `json:"serverlist"`
		}
	}
	if resp.StatusCode != 200 || json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&data) != nil {
		return
	}
	var servers []endpoint
	for _, e := range data.Response.Servers {
		host, _, err := net.SplitHostPort(e.Host)
		if e.Type != "websockets" || err != nil || host == "" {
			continue
		}
		if e.DC == "" {
			e.DC = host
		}
		servers = append(servers, e)
	}
	if len(servers) == 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.servers = append(servers, seeds...)
	c.nextDiscovery = time.Now().Add(6 * time.Hour)
}

// Pick at most one endpoint per data center per round.
func rounds(servers []endpoint) [][]endpoint {
	var groups [][]endpoint
	seen := map[string]bool{}
	for _, preferred := range []bool{true, false} {
		for _, e := range servers {
			if strings.HasSuffix(e.Host, ":443") != preferred || seen[e.Host] {
				continue
			}
			seen[e.Host] = true
			i := 0
			for ; i < len(groups); i++ {
				if len(groups[i]) < 3 && !slices.ContainsFunc(groups[i], func(x endpoint) bool { return x.DC == e.DC }) {
					break
				}
			}
			if i == len(groups) {
				groups = append(groups, nil)
			}
			groups[i] = append(groups[i], e)
		}
	}
	return groups
}

func (c *Client) connect(ctx context.Context) (*session, error) {
	var last = errors.New("Steam CM unavailable")
	for _, group := range rounds(c.endpoints()) {
		s, err := c.race(ctx, group)
		if err == nil {
			return s, nil
		}
		last = err
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
	}
	return nil, last
}
func (c *Client) race(ctx context.Context, group []endpoint) (*session, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	type result struct {
		s   *session
		err error
	}
	ch := make(chan result)
	for _, e := range group {
		go func() {
			s, err := c.login(ctx, e)
			select {
			case ch <- result{s, err}:
			case <-ctx.Done():
				if s != nil {
					s.ws.CloseNow()
				}
			}
		}()
	}
	var last error
	for range group {
		select {
		case r := <-ch:
			if r.err == nil {
				return r.s, nil
			}
			last = r.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return nil, last
}

type session struct {
	ws             *websocket.Conn
	steam, id, job uint64
	interval       time.Duration
	queue          []message
}

func (c *Client) login(ctx context.Context, e endpoint) (*session, error) {
	u := url.URL{Scheme: "wss", Host: e.Host, Path: "/cmsocket/"}
	// net/http detaches a dial from request cancellation for connection pooling.
	// Each CM upgrade is single-use, so stop losing dials with the login race.
	tr := c.transport.Clone()
	dial := tr.DialContext
	if dial == nil {
		dial = (&net.Dialer{}).DialContext
	}
	tr.DialContext = func(parent context.Context, network, addr string) (net.Conn, error) {
		dialCtx, cancel := context.WithCancel(parent)
		defer cancel()
		stop := context.AfterFunc(ctx, cancel)
		defer stop()
		return dial(dialCtx, network, addr)
	}
	defer tr.CloseIdleConnections()
	ws, _, err := websocket.Dial(ctx, u.String(), &websocket.DialOptions{HTTPClient: &http.Client{Transport: tr}})
	if err != nil {
		return nil, err
	}
	ws.SetReadLimit(maxPacket)
	s := &session{ws: ws, steam: 0x01a0000000000000, interval: 30 * time.Second}
	body := proto{}.num(1, 65580).data(6, []byte("english")).num(7, 16).data(80, []byte("anonymous"))
	if err = s.send(ctx, logon, 0, body); err == nil {
		var m message
		m, err = s.receive(ctx, logonResponse, 0)
		if err == nil {
			var result uint64
			err = m.body.each(func(f field) error {
				switch f.n {
				case 1:
					result = f.v
				case 3:
					if f.v > 0 && f.v <= 300 {
						s.interval = time.Duration(f.v) * time.Second
					}
				}
				return nil
			})
			if err == nil && result == 1 {
				s.steam, s.id = m.steam, m.session
				return s, nil
			}
			err = fmt.Errorf("Steam anonymous login failed (%d)", result)
		}
	}
	ws.CloseNow()
	return nil, err
}

func (s *session) send(ctx context.Context, msg uint32, job uint64, b proto) error {
	h := proto{}.fixed(1, s.steam).num(2, s.id)
	if job != 0 {
		h = h.fixed(10, job)
	}
	return s.ws.Write(ctx, websocket.MessageBinary, frame(msg, h, b))
}
func (s *session) receive(ctx context.Context, kind uint32, job uint64) (message, error) {
	for {
		if len(s.queue) == 0 {
			typ, p, err := s.ws.Read(ctx)
			if err != nil {
				return message{}, err
			}
			if typ != websocket.MessageBinary {
				return message{}, invalid
			}
			s.queue, err = unpack(p)
			if err != nil {
				return message{}, err
			}
			continue
		}
		m := s.queue[0]
		s.queue[0] = message{}
		s.queue = s.queue[1:]
		if m.kind == loggedOff {
			return message{}, errors.New("Steam CM logged off")
		}
		if m.kind != kind || job != 0 && m.target != 0 && m.target != job {
			continue
		}
		if m.result > 1 {
			return message{}, fmt.Errorf("Steam CM error %d", m.result)
		}
		return m, nil
	}
}
