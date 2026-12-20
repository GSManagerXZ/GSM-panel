package main

import (
	"bytes"
	"strings"
	"testing"
)

func TestReadMaskedLineMasksUTF8AndErasesOnBackspace(t *testing.T) {
	var output bytes.Buffer
	password, err := readMaskedLine(strings.NewReader("密a码\b \t\r"), &output)
	if err != nil {
		t.Fatal(err)
	}
	if string(password) != "密a \t" {
		t.Fatalf("密码内容错误：%q", password)
	}
	want := "***\b \b**"
	if output.String() != want {
		t.Fatalf("星号回显错误：期望 %q，实际 %q", want, output.String())
	}
}

func TestReadMaskedLineIgnoresArrowSequencesAndCancels(t *testing.T) {
	var output bytes.Buffer
	password, err := readMaskedLine(strings.NewReader("\x1b[A1\x1b[1;5D2\x1bOA\r"), &output)
	if err != nil {
		t.Fatal(err)
	}
	if string(password) != "12" || output.String() != "**" {
		t.Fatalf("方向键不应进入密码：%q，%q", password, output.String())
	}
	for _, cancel := range []byte{0x03, 0x04} {
		output.Reset()
		password, err = readMaskedLine(strings.NewReader("secret"+string(cancel)), &output)
		if err != nil || password != nil || output.String() != "******" {
			t.Fatalf("取消输入不应提交密码：%v，%q，%q", err, password, output.String())
		}
	}
}

func TestReadMaskedLineRejectsInvalidUTF8(t *testing.T) {
	if _, err := readMaskedLine(strings.NewReader("abc\x80"), &bytes.Buffer{}); err == nil {
		t.Fatal("无效 UTF-8 应返回错误")
	}
}
