// Package steampics reads public app metadata over anonymous Steam CM sessions.
package steampics

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"encoding/binary"
	"errors"
	"io"

	"google.golang.org/protobuf/encoding/protowire"
)

const (
	protoMask       = 0x80000000
	multi           = 1
	heartbeat       = 703
	logonResponse   = 751
	loggedOff       = 757
	logon           = 5514
	productRequest  = 8903
	productResponse = 8904
	tokenRequest    = 8905
	tokenResponse   = 8906
	maxPacket       = 16 << 20
)

var invalid = errors.New("invalid Steam CM payload")
var le = binary.LittleEndian

type proto []byte

func (p proto) num(n protowire.Number, v uint64) proto {
	return protowire.AppendVarint(protowire.AppendTag(p, n, 0), v)
}
func (p proto) fixed(n protowire.Number, v uint64) proto {
	return protowire.AppendFixed64(protowire.AppendTag(p, n, 1), v)
}
func (p proto) data(n protowire.Number, v []byte) proto {
	return protowire.AppendBytes(protowire.AppendTag(p, n, 2), v)
}

type field struct {
	n   protowire.Number
	typ protowire.Type
	v   uint64
	b   proto
}

func (p proto) each(fn func(field) error) error {
	for len(p) > 0 {
		n, t, k := protowire.ConsumeTag(p)
		if k < 0 {
			return invalid
		}
		p = p[k:]
		f := field{n: n, typ: t}
		switch t {
		case 0:
			f.v, k = protowire.ConsumeVarint(p)
		case 1:
			f.v, k = protowire.ConsumeFixed64(p)
		case 2:
			f.b, k = protowire.ConsumeBytes(p)
		default:
			k = protowire.ConsumeFieldValue(n, t, p)
		}
		if k < 0 {
			return invalid
		}
		if err := fn(f); err != nil {
			return err
		}
		p = p[k:]
	}
	return nil
}

// Repeated uint32 fields may use packed or unpacked encoding.
func (f field) ids(fn func(uint32)) error {
	if f.typ == 0 {
		if f.v > 1<<32-1 {
			return invalid
		}
		fn(uint32(f.v))
		return nil
	}
	if f.typ != 2 {
		return invalid
	}
	for len(f.b) > 0 {
		v, n := protowire.ConsumeVarint(f.b)
		if n < 0 || v > 1<<32-1 {
			return invalid
		}
		fn(uint32(v))
		f.b = f.b[n:]
	}
	return nil
}

func frame(msg uint32, h, b proto) []byte {
	p := le.AppendUint32(nil, msg|protoMask)
	p = le.AppendUint32(p, uint32(len(h)))
	return append(append(p, h...), b...)
}

type message struct {
	kind                           uint32
	steam, session, target, result uint64
	body                           proto
}

func unpack(p []byte) ([]message, error) {
	var out []message
	budget := maxPacket
	var visit func([]byte, int) error
	visit = func(p []byte, depth int) error {
		if len(p) < 8 || len(p) > maxPacket || depth > 4 || len(out) >= 8192 || le.Uint32(p)&protoMask == 0 {
			return invalid
		}
		n := int(le.Uint32(p[4:]))
		if n < 0 || n > len(p)-8 {
			return invalid
		}
		m := message{kind: le.Uint32(p) &^ protoMask, body: p[8+n:]}
		err := proto(p[8 : 8+n]).each(func(f field) error {
			switch f.n {
			case 1:
				m.steam = f.v
			case 2:
				m.session = f.v
			case 11:
				m.target = f.v
			case 13:
				m.result = f.v
			}
			return nil
		})
		if err != nil {
			return err
		}
		if m.kind != multi {
			out = append(out, m)
			return nil
		}
		var size uint64
		var body []byte
		err = m.body.each(func(f field) error {
			switch f.n {
			case 1:
				size = f.v
			case 2:
				body = f.b
			}
			return nil
		})
		if err != nil || size > uint64(budget) {
			return invalid
		}
		if size != 0 {
			body, err = inflate(body, int(size))
			if err != nil {
				return err
			}
			budget -= int(size)
		}
		for len(body) > 0 {
			if len(body) < 4 {
				return invalid
			}
			l := int(le.Uint32(body))
			body = body[4:]
			if l <= 0 || l > len(body) {
				return invalid
			}
			if err := visit(body[:l], depth+1); err != nil {
				return err
			}
			body = body[l:]
		}
		return nil
	}
	err := visit(p, 0)
	return out, err
}

func inflate(b []byte, size int) ([]byte, error) {
	for _, open := range []func(io.Reader) (io.ReadCloser, error){
		func(r io.Reader) (io.ReadCloser, error) { return gzip.NewReader(r) },
		zlib.NewReader,
		func(r io.Reader) (io.ReadCloser, error) { return flate.NewReader(r), nil },
	} {
		r, err := open(bytes.NewReader(b))
		if err != nil {
			continue
		}
		data, err := io.ReadAll(io.LimitReader(r, int64(size)+1))
		r.Close()
		if err == nil && len(data) == size {
			return data, nil
		}
	}
	return nil, invalid
}
