package steampics

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const vdf = `"appinfo" { "depots" { "branches" {
"z" { "buildid" "7" }
"priv" { "buildid" "5" "pwdrequired" "true" }
"hidden" { "buildid" "2" "pwdrequired" "-1" }
"locked" { "buildid" "3" "pwdrequired" "1" }
"-bad" { "buildid" "1" }
"bad/name" { "buildid" "1" }
"public" { "buildid" "123" "timeupdated" "1234" "description" "Test" "lcsrequired" "1" }
"beta" { "buildid" "6" }
} } }`

func binaryApp() []byte {
	p := []byte("\x00appinfo\x00\x00depots\x00\x00branches\x00\x00public\x00\x02buildid\x00")
	p = le.AppendUint32(p, 456)
	p = append(p, []byte("\x01description\x00Hello\x00\x07timeupdated\x00")...)
	p = le.AppendUint64(p, 12345)
	return append(p, 8, 8, 8, 8, 8)
}

func TestMulti(t *testing.T) {
	var plain []byte
	for _, kind := range []uint32{5501, heartbeat} {
		p := frame(kind, nil, nil)
		plain = append(le.AppendUint32(plain, uint32(len(p))), p...)
	}
	for _, codec := range []string{"none", "gzip", "zlib", "deflate"} {
		var buf bytes.Buffer
		var w io.WriteCloser
		switch codec {
		case "gzip":
			w = gzip.NewWriter(&buf)
		case "zlib":
			w = zlib.NewWriter(&buf)
		case "deflate":
			w, _ = flate.NewWriter(&buf, 1)
		}
		var body proto
		if w != nil {
			w.Write(plain)
			w.Close()
			body = body.num(1, uint64(len(plain))).data(2, buf.Bytes())
		} else {
			body = body.data(2, plain)
		}
		msgs, err := unpack(frame(multi, nil, body))
		if err != nil || len(msgs) != 2 || msgs[0].kind != 5501 || msgs[1].kind != heartbeat {
			t.Fatal(codec, err)
		}
	}
	var bomb bytes.Buffer
	w := gzip.NewWriter(&bomb)
	w.Write(make([]byte, maxPacket+1))
	w.Close()
	for _, n := range []uint64{maxPacket + 1, 128} {
		if _, err := unpack(frame(multi, nil, proto{}.num(1, n).data(2, bomb.Bytes()))); err == nil {
			t.Fatal("oversized Multi accepted")
		}
	}
	for _, p := range [][]byte{make([]byte, maxApp+1), binaryApp()[:20], []byte(vdf[:len(vdf)-2])} {
		if _, err := parseApp(p); err == nil {
			t.Fatal("malformed KV accepted")
		}
	}
}

func localCM(t *testing.T, handler func(*websocket.Conn)) *Client {
	t.Helper()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/cmsocket/" {
			t.Error(r.URL.Path)
		}
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer ws.CloseNow()
		handler(ws)
	}))
	t.Cleanup(srv.Close)
	directory := srv.Client()
	directory.Transport.(*http.Transport).Proxy = nil
	c := NewClient(Options{HTTPClient: directory})
	c.transport.Proxy = nil
	c.transport.TLSClientConfig = srv.Client().Transport.(*http.Transport).TLSClientConfig
	c.servers = []endpoint{{Host: srv.Listener.Addr().String(), DC: "fast"}}
	c.nextDiscovery = time.Now().Add(time.Hour)
	t.Cleanup(c.Close)
	return c
}
func readCM(t *testing.T, ws *websocket.Conn) message {
	_, p, err := ws.Read(t.Context())
	if err != nil {
		return message{}
	}
	ms, err := unpack(p)
	if err != nil || len(ms) != 1 {
		t.Error("bad request", err)
		return message{}
	}
	return ms[0]
}
func writeCM(t *testing.T, ws *websocket.Conn, kind uint32, body proto) {
	err := ws.Write(t.Context(), websocket.MessageBinary, frame(kind, proto{}.fixed(1, 999).num(2, 42), body))
	if err != nil {
		t.Error(err)
	}
}
func acceptLogin(t *testing.T, ws *websocket.Conn) {
	m := readCM(t, ws)
	want := proto{}.num(1, 65580).data(6, []byte("english")).num(7, 16).data(80, []byte("anonymous"))
	if m.kind != logon || m.steam != 0x01a0000000000000 || !bytes.Equal(m.body, want) {
		t.Error("invalid logon", m)
	}
	writeCM(t, ws, 5501, nil)
	writeCM(t, ws, logonResponse, proto{}.num(1, 1).num(3, 1).num(7, 120))
}
func TestProductsAndTokens(t *testing.T) {
	beat := make(chan struct{})
	c := localCM(t, func(ws *websocket.Conn) {
		acceptLogin(t, ws)
		m := readCM(t, ws)
		var want proto
		for id := uint64(1); id <= 5; id++ {
			want = want.data(2, proto{}.num(1, id).num(2, 0))
		}
		if m.kind != productRequest || m.steam != 999 || m.session != 42 || !bytes.Equal(m.body, want) {
			t.Error("invalid products", m)
		}
		writeCM(t, ws, productResponse, proto{}.data(1, proto{}.num(1, 1).data(5, []byte(vdf+"\x00"))).num(6, 1))
		writeCM(t, ws, heartbeat, nil)
		writeCM(t, ws, productResponse, proto{}.data(1, proto{}.num(1, 2).num(3, 1)).data(1, proto{}.num(1, 3).num(3, 1)).num(2, 4).data(1, proto{}.num(1, 5).data(5, binaryApp())))
		m = readCM(t, ws)
		if m.kind != tokenRequest || !bytes.Equal(m.body, proto{}.num(2, 2).num(2, 3)) {
			t.Error("invalid token request", m)
		}
		writeCM(t, ws, tokenResponse, proto{}.data(3, proto{}.num(1, 2).num(2, 9999)).data(4, []byte{3}))
		m = readCM(t, ws)
		if m.kind != productRequest || !bytes.Equal(m.body, proto{}.data(2, proto{}.num(1, 2).num(2, 9999))) {
			t.Error("invalid retry", m)
		}
		writeCM(t, ws, productResponse, proto{}.data(1, proto{}.num(1, 2).data(5, binaryApp())))
		if readCM(t, ws).kind == heartbeat {
			close(beat)
		}
	})
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	out, err := c.FetchApps(ctx, []uint32{1, 2, 3, 4, 5})
	if err != nil || len(out[1].Branches) != 3 || out[1].PublicBuildID != "123" || out[2].PublicBuildID != "456" || !out[3].AnonymousDenied || !out[4].Unknown || out[5].PublicBuildID != "456" {
		t.Fatal(err, out)
	}
	b := out[1].Branches
	if b[0].Name != "public" || b[1].Name != "beta" || b[2].Name != "z" || b[0].Description != "Test" || !b[0].LicenseRequired || *b[0].TimeUpdated != 1234 || *out[2].Branches[0].TimeUpdated != 12345 {
		t.Fatal(b)
	}
	select {
	case <-beat:
	case <-ctx.Done():
		t.Fatal("missing heartbeat")
	}
}

func TestMalformedBatchDiscarded(t *testing.T) {
	for _, pending := range []bool{false, true} {
		t.Run(fmt.Sprintf("pending=%t", pending), func(t *testing.T) {
			var attempts atomic.Int32
			c := localCM(t, func(ws *websocket.Conn) {
				acceptLogin(t, ws)
				if readCM(t, ws).kind != productRequest {
					t.Error("expected product request")
					return
				}
				attempts.Add(1)
				body := proto{}.data(1, proto{}.num(1, 90).data(5, binaryApp()))
				if pending {
					writeCM(t, ws, productResponse, body.num(6, 1))
					body = nil
				}
				writeCM(t, ws, productResponse, append(body, 0x80))
			})
			ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
			defer cancel()
			out, err := c.FetchApps(ctx, []uint32{90})
			if err == nil || len(out) != 0 || attempts.Load() != 2 {
				t.Fatalf("out=%v err=%v attempts=%d", out, err, attempts.Load())
			}
		})
	}
}

func TestRaceReuseReconnect(t *testing.T) {
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	var logins, queries atomic.Int32
	c := localCM(t, func(ws *websocket.Conn) {
		logins.Add(1)
		acceptLogin(t, ws)
		for {
			m := readCM(t, ws)
			if m.kind == 0 {
				return
			}
			if m.kind == heartbeat {
				continue
			}
			if queries.Add(1) == 2 {
				return
			}
			var ids []uint32
			err := m.body.each(func(f field) error {
				return f.b.each(func(k field) error {
					if k.n == 1 {
						ids = append(ids, uint32(k.v))
					}
					return nil
				})
			})
			if err != nil || len(ids) > 32 {
				t.Error(err, len(ids))
			}
			var b proto
			for _, id := range ids {
				b = b.num(2, uint64(id))
			}
			writeCM(t, ws, productResponse, b)
		}
	})
	c.servers = append([]endpoint{{Host: "slow1:443", DC: "a"}, {Host: "slow2:443", DC: "b"}}, c.servers...)
	canceled := make(chan struct{}, 4)
	c.transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		if strings.HasPrefix(address, "slow") {
			<-ctx.Done()
			canceled <- struct{}{}
			return nil, ctx.Err()
		}
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			ids := make([]uint32, 33)
			for i := range ids {
				ids[i] = uint32(i + 1)
			}
			out, err := c.FetchApps(ctx, ids)
			if err != nil || len(out) != 33 || !out[33].Unknown {
				t.Error(err, len(out))
			}
		})
	}
	wg.Wait()
	if logins.Load() != 2 || queries.Load() != 9 {
		t.Fatal(logins.Load(), queries.Load())
	}
	for range 4 {
		select {
		case <-canceled:
		case <-ctx.Done():
			t.Fatal("slow dial still running")
		}
	}
}

func TestRounds(t *testing.T) {
	r := rounds(append(slices.Clone(seeds), seeds...))
	if len(r) != 2 || len(r[0]) != 3 || r[0][0].DC == r[0][1].DC || r[0][0].DC == r[0][2].DC {
		t.Fatal(r)
	}
}
