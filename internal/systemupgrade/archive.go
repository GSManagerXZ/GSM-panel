package systemupgrade

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"context"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"io"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

type cancelReaderAt struct {
	ctx context.Context
	r   io.ReaderAt
}

func (r cancelReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.ReadAt(p, off)
}

func readAt(r io.ReaderAt, p []byte, off int64) bool {
	n, err := r.ReadAt(p, off)
	return n == len(p) && (err == nil || err == io.EOF)
}

var le16 = binary.LittleEndian.Uint16
var le32 = binary.LittleEndian.Uint32

type zipEntry struct {
	name             string
	dir              bool
	start, data, end int64
	size             int64
	method           uint16
	crc              uint32
}

func zipIndex(r io.ReaderAt, size int64) ([]zipEntry, error) {
	var end [22]byte
	endAt := size - int64(len(end))
	if endAt < 0 || !readAt(r, end[:], endAt) || string(end[:4]) != "PK\x05\x06" ||
		le32(end[4:]) != 0 || le16(end[8:]) != le16(end[10:]) || le16(end[20:]) != 0 {
		return nil, errors.New("ZIP 尾记录不是无注释的单卷 ZIP32 格式")
	}
	count := int(le16(end[10:]))
	start := int64(le32(end[16:]))
	if count == 0 || count > maxEntries || start+int64(le32(end[12:])) != endAt {
		return nil, errors.New("ZIP 中央目录范围或条目数量无效")
	}
	invalidEntry := errors.New("ZIP 条目头不一致，或包含不支持的扩展、链接或类型")
	entries := make([]zipEntry, 0, count)
	cursor := start
	for range count {
		var central [46]byte
		if cursor+46 > endAt || !readAt(r, central[:], cursor) || string(central[:4]) != "PK\x01\x02" {
			return nil, invalidEntry
		}
		flags, method := le16(central[8:]), le16(central[10:])
		nameLen, attrs := int64(le16(central[28:])), le32(central[38:])
		if flags & ^uint16(0x0806) != 0 || le16(central[6:]) >= 45 || (method != 0 && method != 8) ||
			method == 0 && flags&6 != 0 || central[30] != 0 || central[31] != 0 || le32(central[32:]) != 0 ||
			nameLen < 1 || nameLen > maxPath+1 || attrs&0x400 != 0 || cursor+46+nameLen > endAt {
			return nil, invalidEntry
		}
		names := make([]byte, nameLen)
		if !readAt(r, names, cursor+46) || !utf8.Valid(names) {
			return nil, invalidEntry
		}
		cursor += 46 + nameLen
		name := string(names)
		dir := strings.HasSuffix(name, "/")
		mode := attrs >> 16 & 0o170000
		if mode != 0 && !(dir && mode == 0o040000) && !(!dir && mode == 0o100000) || !dir && attrs&0x10 != 0 {
			return nil, invalidEntry
		}
		localAt := int64(le32(central[42:]))
		dataAt := localAt + 30 + nameLen
		compressed, size := int64(le32(central[20:])), int64(le32(central[24:]))
		var local [30]byte
		if dataAt+compressed > start || method == 0 && size != compressed ||
			!readAt(r, local[:], localAt) || string(local[:4]) != "PK\x03\x04" ||
			!bytes.Equal(local[4:26], central[6:28]) || int64(le16(local[26:])) != nameLen || le16(local[28:]) != 0 ||
			!readAt(r, names, localAt+30) || string(names) != name {
			return nil, invalidEntry
		}
		entries = append(entries, zipEntry{strings.TrimSuffix(name, "/"), dir, localAt, dataAt, dataAt + compressed, size, method, le32(central[16:])})
	}
	if cursor != endAt {
		return nil, errors.New("ZIP 中央目录实际大小不符")
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].start < entries[j].start })
	cursor = 0
	for _, entry := range entries {
		if entry.start != cursor {
			return nil, errors.New("ZIP 含未索引或重叠的本地条目")
		}
		cursor = entry.end
	}
	if cursor != start {
		return nil, errors.New("ZIP 含未索引的本地数据")
	}
	return entries, nil
}

func walkZIP(r cancelReaderAt, size int64, c *catalog) error {
	entries, err := zipIndex(r, size)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if err := readZIPEntry(r, e, c); err != nil {
			return err
		}
	}
	return nil
}

func readZIPEntry(r cancelReaderAt, e zipEntry, c *catalog) error {
	section := io.NewSectionReader(r, e.data, e.end-e.data)
	var stream io.Reader = section
	var buffered *bufio.Reader
	if e.method == 8 {
		buffered = bufio.NewReader(section)
		deflated := flate.NewReader(buffered)
		defer deflated.Close()
		// 解压器可能仍在消耗已缓冲的压缩数据，因此也在输出端检查取消。
		stream = cancelReader{r.ctx, deflated}
	}
	crc := crc32.NewIEEE()
	if err := c.add(e.name, e.dir, e.size, io.TeeReader(stream, crc)); err != nil {
		return err
	}
	n, _ := section.Seek(0, io.SeekCurrent)
	if crc.Sum32() != e.crc || n != e.end-e.data || buffered != nil && buffered.Buffered() != 0 {
		return errors.New("ZIP 载荷 CRC 或压缩流边界不符")
	}
	return nil
}

type cancelReader struct {
	ctx context.Context
	r   io.Reader
}

func (r cancelReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

func zero(p []byte) bool {
	for _, b := range p {
		if b != 0 {
			return false
		}
	}
	return true
}

func tarOctal(p []byte) (int64, error) {
	p = bytes.Trim(p, " \x00")
	if len(p) == 0 {
		return 0, nil
	}
	n, err := strconv.ParseUint(string(p), 8, 63)
	return int64(n), err
}

func tarString(p []byte) (string, bool) {
	if n := bytes.IndexByte(p, 0); n >= 0 {
		return string(p[:n]), zero(p[n:])
	}
	return string(p), true
}

func walkTAR(ctx context.Context, compressed io.Reader, c *catalog) error {
	gz, err := gzip.NewReader(bufio.NewReader(compressed))
	if err != nil {
		return errors.New("TAR.GZ 压缩头损坏")
	}
	defer gz.Close()
	// 独立限制头、长路径记录、对齐填充和尾部零块的实际解压量。
	input := &io.LimitedReader{R: cancelReader{ctx, gz}, N: maxPayload + (32 << 20) + 1}
	var block [512]byte
	var longName string
	for {
		if _, err := io.ReadFull(input, block[:]); err != nil {
			return errors.New("TAR 头或载荷不完整，或超过解压总量上限")
		}
		if zero(block[:]) {
			break
		}
		checksum, sumErr := tarOctal(block[148:156])
		var actual int64
		for i, b := range block {
			if i >= 148 && i < 156 {
				b = ' '
			}
			actual += int64(b)
		}
		name, clean := tarString(block[:100])
		size, sizeErr := tarOctal(block[124:136])
		if sumErr != nil || checksum != actual || sizeErr != nil || size > maxFile || !clean ||
			string(block[257:265]) != "ustar  \x00" || !zero(block[157:257]) || !zero(block[369:]) {
			return errors.New("TAR 条目头、校验和或 GNU 结构无效")
		}
		switch block[156] {
		case 'L':
			if longName != "" || name != "././@LongLink" || size < 2 || size > maxPath+2 {
				return errors.New("TAR 长路径记录无效")
			}
			data := make([]byte, size)
			if _, err := io.ReadFull(input, data); err != nil || data[len(data)-1] != 0 || bytes.IndexByte(data[:len(data)-1], 0) >= 0 {
				return errors.New("TAR 长路径记录损坏")
			}
			longName = string(data[:len(data)-1])
		case '0', 0, '5':
			if longName != "" {
				if len(longName) <= 100 || name == "" || !strings.HasPrefix(longName, name) {
					return errors.New("TAR 长路径与条目头不一致")
				}
				name, longName = longName, ""
			}
			dir := block[156] == '5'
			if dir {
				name = strings.TrimSuffix(name, "/")
			}
			if err := c.add(name, dir, size, io.LimitReader(input, size)); err != nil {
				return err
			}
		default:
			return errors.New("TAR 包含链接、稀疏、PAX 或其他特殊条目")
		}
		padding := (512 - size%512) % 512
		if _, err := io.ReadFull(input, block[:padding]); err != nil || !zero(block[:padding]) {
			return errors.New("TAR 条目填充不完整或包含额外数据")
		}
	}
	if _, err := io.ReadFull(input, block[:]); err != nil || longName != "" || !zero(block[:]) {
		return errors.New("TAR 缺少完整的两个结束块")
	}
	var tail [8192]byte
	for {
		n, err := input.Read(tail[:])
		if !zero(tail[:n]) {
			return errors.New("TAR 尾部包含未声明的数据")
		}
		if err == io.EOF && input.N > 0 {
			return nil
		}
		if err != nil || input.N == 0 {
			return errors.New("TAR.GZ 压缩流损坏或超过解压总量上限")
		}
	}
}
