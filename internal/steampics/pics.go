package steampics

import (
	"context"
	"slices"
)

func (s *session) batch(ctx context.Context, ids []uint32, out map[uint32]AppBranches) error {
	missing, err := s.products(ctx, ids, nil, out)
	if err != nil || len(missing) == 0 {
		return err
	}
	var req proto
	for _, id := range missing {
		req = req.num(2, uint64(id))
	}
	s.job++
	if err := s.send(ctx, tokenRequest, s.job, req); err != nil {
		return err
	}
	reply, err := s.receive(ctx, tokenResponse, s.job)
	if err != nil {
		return err
	}
	tokens := map[uint32]uint64{}
	err = reply.body.each(func(f field) error {
		switch f.n {
		case 3:
			var id uint32
			var token uint64
			if err := f.b.each(func(k field) error {
				switch k.n {
				case 1:
					id = uint32(k.v)
				case 2:
					token = k.v
				}
				return nil
			}); err != nil {
				return err
			}
			if slices.Contains(missing, id) && token != 0 {
				tokens[id] = token
			}
		case 4:
			return f.ids(func(id uint32) {
				if slices.Contains(missing, id) {
					out[id] = AppBranches{AnonymousDenied: true}
				}
			})
		}
		return nil
	})
	if err != nil {
		return err
	}
	var retry []uint32
	for _, id := range missing {
		if out[id].AnonymousDenied {
			continue
		}
		if tokens[id] != 0 {
			retry = append(retry, id)
		} else {
			out[id] = AppBranches{Unknown: true}
		}
	}
	if len(retry) == 0 {
		return nil
	}
	stillMissing, err := s.products(ctx, retry, tokens, out)
	for _, id := range stillMissing {
		out[id] = AppBranches{Unknown: true}
	}
	return err
}

func (s *session) products(ctx context.Context, ids []uint32, tokens map[uint32]uint64, out map[uint32]AppBranches) ([]uint32, error) {
	var req proto
	wanted := map[uint32]bool{}
	for _, id := range ids {
		delete(out, id)
		wanted[id] = true
		app := proto{}.num(1, uint64(id)).num(2, tokens[id])
		req = req.data(2, app)
	}
	s.job++
	if err := s.send(ctx, productRequest, s.job, req); err != nil {
		return nil, err
	}
	var missing []uint32
	for {
		reply, err := s.receive(ctx, productResponse, s.job)
		if err != nil {
			return nil, err
		}
		pending := false
		err = reply.body.each(func(f field) error {
			switch f.n {
			case 1:
				var id uint32
				var needToken bool
				var buf []byte
				if err := f.b.each(func(k field) error {
					switch k.n {
					case 1:
						id = uint32(k.v)
					case 3:
						needToken = k.v != 0
					case 5:
						buf = k.b
					}
					return nil
				}); err != nil {
					return err
				}
				if !wanted[id] {
					return nil
				}
				delete(wanted, id)
				if needToken {
					missing = append(missing, id)
					return nil
				}
				app, err := parseApp(buf)
				if err != nil {
					out[id] = AppBranches{Unknown: true}
				} else {
					out[id] = app
				}
			case 2:
				return f.ids(func(id uint32) {
					if wanted[id] {
						out[id] = AppBranches{Unknown: true}
						delete(wanted, id)
					}
				})
			case 6:
				pending = f.v != 0
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
		if !pending {
			break
		}
	}
	for id := range wanted {
		out[id] = AppBranches{Unknown: true}
	}
	return missing, nil
}
