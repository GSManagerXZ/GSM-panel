package main

import (
	"errors"
	"fmt"
	"io"
	"runtime"
	"unicode/utf8"

	"golang.org/x/term"
)

// readMaskedPassword 在终端原始模式下读取一行密码：每个字符回显一个星号，
// 退格同时删除星号，回车结束；Ctrl+C 或 Ctrl+D 取消。
func readMaskedPassword(fd int, input io.Reader, output io.Writer) ([]byte, error) {
	state, err := term.MakeRaw(fd)
	if err != nil {
		return nil, fmt.Errorf("无法切换终端密码输入模式：%w", err)
	}
	defer term.Restore(fd, state)
	return readMaskedLine(input, output)
}

func readMaskedLine(input io.Reader, output io.Writer) ([]byte, error) {
	var password []byte
	var pending []byte
	var one [1]byte
	escape := 0 // 0：普通输入；1：收到 Esc；2：正在跳过方向键等转义序列
	for {
		n, err := input.Read(one[:])
		if n == 0 {
			if err == nil {
				continue
			}
			if errors.Is(err, io.EOF) {
				return nil, nil
			}
			return nil, fmt.Errorf("读取密码输入失败：%w", err)
		}
		b := one[0]
		if escape == 1 {
			if b == '[' || b == 'O' {
				escape = 2
				continue
			}
			escape = 0
		} else if escape == 2 {
			if b >= 0x40 && b <= 0x7e {
				escape = 0
			}
			continue
		}
		if b == 0x1b {
			escape = 1
			continue
		}
		if b >= utf8.RuneSelf {
			pending = append(pending, b)
			if !utf8.FullRune(pending) {
				if len(pending) > utf8.UTFMax {
					clear(pending)
					return nil, errors.New("密码输入包含无效的 UTF-8 字符")
				}
				continue
			}
			r, size := utf8.DecodeRune(pending)
			clear(pending)
			pending = pending[:0]
			if r == utf8.RuneError && size == 1 {
				return nil, errors.New("密码输入包含无效的 UTF-8 字符")
			}
			password = utf8.AppendRune(password, r)
			if _, err := io.WriteString(output, "*"); err != nil {
				return nil, fmt.Errorf("回显密码输入失败：%w", err)
			}
			continue
		}
		if len(pending) > 0 {
			clear(pending)
			return nil, errors.New("密码输入包含无效的 UTF-8 字符")
		}
		switch b {
		case 0x03, 0x04, 0x1a:
			return nil, nil
		case '\r':
			return password, nil
		case '\n':
			if runtime.GOOS != "windows" {
				return password, nil
			}
		case '\b', 0x7f:
			if len(password) > 0 {
				_, size := utf8.DecodeLastRune(password)
				password = password[:len(password)-size]
				if _, err := io.WriteString(output, "\b \b"); err != nil {
					return nil, fmt.Errorf("回显密码退格失败：%w", err)
				}
			}
		default:
			if b == '\t' || b >= 0x20 {
				password = append(password, b)
				if _, err := io.WriteString(output, "*"); err != nil {
					return nil, fmt.Errorf("回显密码输入失败：%w", err)
				}
			}
		}
	}
}
