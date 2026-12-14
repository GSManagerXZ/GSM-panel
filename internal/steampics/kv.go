package steampics

import (
	"bytes"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const maxApp = 4 << 20

type Branch struct {
	Name, BuildID, Description string
	TimeUpdated                *int64
	LicenseRequired            bool
}
type AppBranches struct {
	Branches                 []Branch
	PublicBuildID            string
	AnonymousDenied, Unknown bool
}

var branchName = regexp.MustCompile(`^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$`)

func truth(s string) bool {
	s = strings.TrimSpace(s)
	if strings.EqualFold(s, "true") {
		return true
	}
	s = strings.TrimPrefix(strings.TrimPrefix(s, "-"), "+")
	return strings.Trim(s, "0") != "" && strings.Trim(s, "0123456789") == ""
}

type kvReader struct {
	p      []byte
	binary bool
}

func (r *kvReader) skip() {
	for {
		r.p = bytes.TrimLeft(r.p, " \t\r\n")
		if !bytes.HasPrefix(r.p, []byte("//")) {
			return
		}
		_, r.p, _ = bytes.Cut(r.p, []byte("\n"))
	}
}
func (r *kvReader) token() (string, error) {
	r.skip()
	if len(r.p) == 0 {
		return "", invalid
	}
	if r.p[0] != '"' {
		n := bytes.IndexAny(r.p, " \t\r\n{}")
		if n < 0 {
			n = len(r.p)
		}
		if n == 0 {
			return "", invalid
		}
		v := string(r.p[:n])
		r.p = r.p[n:]
		return v, nil
	}
	r.p = r.p[1:]
	var s strings.Builder
	for len(r.p) > 0 {
		c := r.p[0]
		r.p = r.p[1:]
		if c == '"' {
			return s.String(), nil
		}
		if c == '\\' && len(r.p) > 0 && (r.p[0] == '"' || r.p[0] == '\\') {
			c = r.p[0]
			r.p = r.p[1:]
		}
		s.WriteByte(c)
	}
	return "", invalid
}
func (r *kvReader) cstring() (string, error) {
	n := bytes.IndexByte(r.p, 0)
	if n < 0 {
		return "", invalid
	}
	v := string(r.p[:n])
	r.p = r.p[n+1:]
	return v, nil
}
func (r *kvReader) scalar(t byte) (string, error) {
	switch t {
	case 1:
		return r.cstring()
	case 2, 3, 4, 6:
		if len(r.p) < 4 {
			return "", invalid
		}
		v := le.Uint32(r.p)
		r.p = r.p[4:]
		return strconv.FormatInt(int64(int32(v)), 10), nil
	case 5:
		var units []uint16
		for len(r.p) >= 2 {
			v := le.Uint16(r.p)
			r.p = r.p[2:]
			if v == 0 {
				return string(utf16.Decode(units)), nil
			}
			units = append(units, v)
		}
	case 7:
		if len(r.p) < 8 {
			return "", invalid
		}
		v := le.Uint64(r.p)
		r.p = r.p[8:]
		return strconv.FormatUint(v, 10), nil
	}
	return "", invalid
}

// next returns one key/value pair, an object start (0), or an object end (8).
func (r *kvReader) next() (byte, string, string, error) {
	if r.binary {
		t := r.p[0]
		r.p = r.p[1:]
		if t == 8 {
			return t, "", "", nil
		}
		k, err := r.cstring()
		if err != nil || t == 0 {
			return t, k, "", err
		}
		v, err := r.scalar(t)
		return t, k, v, err
	}
	if r.p[0] == '}' {
		r.p = r.p[1:]
		return 8, "", "", nil
	}
	k, err := r.token()
	if err != nil {
		return 0, "", "", err
	}
	r.skip()
	if len(r.p) > 0 && r.p[0] == '{' {
		r.p = r.p[1:]
		return 0, k, "", nil
	}
	v, err := r.token()
	return 1, k, v, err
}

func parseApp(p []byte) (AppBranches, error) {
	var a AppBranches
	if len(p) == 0 || len(p) > maxApp {
		return a, invalid
	}
	r := kvReader{p: p, binary: p[0] <= 8}
	if !r.binary {
		r.p = bytes.TrimRight(bytes.TrimPrefix(p, []byte("\xef\xbb\xbf")), "\x00")
		if !utf8.Valid(r.p) {
			return a, invalid
		}
	}
	var path []string
	var b Branch
	var private, found bool
	branchDepth := -1
	for {
		if !r.binary {
			r.skip()
		}
		if len(r.p) == 0 {
			break
		}
		t, k, v, err := r.next()
		if err != nil {
			return AppBranches{}, err
		}
		d := len(path)
		switch t {
		case 0:
			if d >= 64 {
				return AppBranches{}, invalid
			}
			if d == branchDepth {
				b = Branch{Name: k}
				private = false
			} else if (d == 1 || d == 2) && strings.EqualFold(path[d-1], "depots") && strings.EqualFold(k, "branches") {
				branchDepth = d + 1
				found = true
			}
			path = append(path, k)
		case 8:
			if d == 0 {
				if r.binary && len(r.p) == 0 {
					break
				}
				return AppBranches{}, invalid
			}
			if d == branchDepth+1 && !private && b.BuildID != "" && branchName.MatchString(b.Name) {
				a.Branches = append(a.Branches, b)
				if b.Name == "public" {
					a.PublicBuildID = b.BuildID
				}
			}
			if d == branchDepth {
				branchDepth = -1
			}
			path = path[:d-1]
		default:
			if branchDepth < 0 || d != branchDepth+1 {
				continue
			}
			switch strings.ToLower(k) {
			case "buildid":
				b.BuildID = v
			case "description":
				b.Description = v
			case "pwdrequired":
				private = private || truth(v)
			case "lcsrequired":
				b.LicenseRequired = truth(v)
			case "timeupdated":
				if n, e := strconv.ParseInt(v, 10, 64); e == nil && n > 0 {
					b.TimeUpdated = &n
				}
			}
		}
	}
	if len(path) != 0 || !found {
		return AppBranches{}, invalid
	}
	sort.SliceStable(a.Branches, func(i, j int) bool {
		x, y := a.Branches[i].Name, a.Branches[j].Name
		if x == "public" || y == "public" {
			return x == "public" && y != "public"
		}
		return x < y
	})
	return a, nil
}
