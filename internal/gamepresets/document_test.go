package gamepresets

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestValuePatchPreservesBytes(t *testing.T) {
	for _, c := range []struct {
		parser, path, before, want string
		value                      any
	}{
		{ParserProperties, "rcon.port", "\ufeff# 注释\r\nmotd=你好\\u0021\r\nrcon.port : 25575\r\nempty=\r\n", "\ufeff# 注释\r\nmotd=你好\\u0021\r\nrcon.port : 25576\r\nempty=\r\n", "25576"},
		{ParserProperties, "motd", "! x\r\nmotd=Hi\r\nunknown=\\uD83D\\uDE00\r\n", "! x\r\nmotd=\\u4F60\\u597D\\uD83D\\uDE00\r\nunknown=\\uD83D\\uDE00\r\n", "你好😀"},
		{ParserProperties, "empty", "empty=\nunknown=a\\\n  b\n", "empty=\\ leading\nunknown=a\\\n  b\n", " leading"},
		{ParserLineKV, "worldname", "#world\nworldname=Old\nworld=/abc\n", "#world\nworldname=新世界\nworld=/abc\n", "新世界"},
		{ParserJSON, "ports[0].port", "{\n  \"z\": null, \"ports\" : [{\"port\" : 9007199254740993}],\n  \"a\": \"\\\"\"\n}\n", "{\n  \"z\": null, \"ports\" : [{\"port\" : 9007199254740995}],\n  \"a\": \"\\\"\"\n}\n", "9007199254740995"},
		{ParserYAML, "游戏.名称", "# 注释\r\n游戏: {名称: '旧服务器', 空: null}  # 行尾\r\n", "# 注释\r\n游戏: {名称: '新''名称', 空: null}  # 行尾\r\n", "新'名称"},
		{ParserYAML, "worlds[0].pvp", "worlds:\n - pvp: true # 说明\n   name: '原名'\nempty:\n", "worlds:\n - pvp: false # 说明\n   name: '原名'\nempty:\n", false},
		{ParserTOML, "server.flags[1]", "# 注释\r\n[server]\r\nflags = [true, false] # 保留\r\nsetting = { key = 'x' }\r\n", "# 注释\r\n[server]\r\nflags = [true, true] # 保留\r\nsetting = { key = 'x' }\r\n", true},
		{ParserTOML, "server.setting.key", "[server]\nsetting = { key = 'x' }\n[values]\nnumber = 0x20000000000001\n", "[server]\nsetting = { key = '新' }\n[values]\nnumber = 0x20000000000001\n", "新"},
		{ParserTOML, "worlds[1].port", "[[worlds]]\nport=1\n[[worlds]]\nport=2 # 保留\n", "[[worlds]]\nport=1\n[[worlds]]\nport=3 # 保留\n", "3"},
	} {
		t.Run(c.parser+"/"+c.path, func(t *testing.T) {
			nodes, err := ParseDocument(c.parser, c.before)
			if err != nil {
				t.Fatal(err)
			}
			n := lookupNode(nodes, c.path)
			if n == nil || n.EditID == "" {
				t.Fatalf("字段不可编辑：%+v", n)
			}
			old, _ := json.Marshal(n.Value)
			file := FileDefinition{Parser: c.parser}
			unchanged, err := PatchDocument(file, c.before, []Change{{n.EditID, old}})
			if err != nil || unchanged != c.before {
				t.Fatal(unchanged, err)
			}
			value, _ := json.Marshal(c.value)
			out, err := PatchDocument(file, c.before, []Change{{n.EditID, value}})
			if err != nil || out != c.want {
				t.Fatalf("得到 %q，期望 %q，错误 %v", out, c.want, err)
			}
		})
	}
}

func lookupNode(nodes []*Node, path string) *Node {
	for _, n := range nodes {
		if n.Path == path {
			return n
		}
		if child := lookupNode(n.Children, path); child != nil {
			return child
		}
	}
	return nil
}

func TestAmbiguousDocumentAndValidation(t *testing.T) {
	for _, c := range []struct{ parser, text string }{{ParserJSON, `{"a":1,"a":2}`}, {ParserJSON, `{"a":1} x`}, {ParserYAML, "a: 1\na: 2\n"}, {ParserYAML, "a: &key 1\nb: *key\n"}, {ParserTOML, "a=1\na=2\n"}, {ParserProperties, "a=1\n\\u0061=2\n"}, {ParserLineKV, "a=1\na=2\n"}} {
		if _, err := ParseDocument(c.parser, c.text); err == nil {
			t.Fatalf("有歧义的 %s 应回退", c.parser)
		}
	}
	if _, err := ParseDocument("unknown", "a=b"); !errors.Is(err, ErrUnsupported) {
		t.Fatal(err)
	}
	file := FileDefinition{Parser: ParserJSON, Fields: []Field{{Path: "a", Type: "number", Minimum: new(int64(1)), Maximum: new(int64(3))}}}
	if _, err := PatchDocument(file, `{"a":2}`, []Change{{"1", json.RawMessage(`"4"`)}}); err == nil {
		t.Fatal("应拒绝越界值")
	}
	if _, err := PatchDocument(file, `{"a":2}`, []Change{{"1", json.RawMessage(`"1,\"b\":3"`)}}); err == nil {
		t.Fatal("应拒绝改变其他字段")
	}
	large := "a=x\n#" + strings.Repeat("x", maxDocument-5)
	if _, err := PatchDocument(FileDefinition{Parser: ParserProperties}, large, []Change{{"1", json.RawMessage(`"xy"`)}}); err == nil || !strings.Contains(err.Error(), "256 KiB") {
		t.Fatal("替换后的长度必须计入未编辑尾部", err)
	}
}

func TestValuePatchUsesCompatibleMetadata(t *testing.T) {
	file := FileDefinition{Parser: ParserProperties, Fields: []Field{
		{Path: "flag", Type: "boolean"},
		{Path: "port", Type: "number", Minimum: new(int64(10))},
		{Path: "mode", Type: "select", Options: []string{"new"}},
	}}
	before := "flag=yes\nport=11\nmode=old\n"
	got, err := PatchDocument(file, before, []Change{{"1", json.RawMessage(`"no"`)}, {"2", json.RawMessage(`"12"`)}, {"3", json.RawMessage(`"old"`)}})
	if err != nil || got != "flag=no\nport=12\nmode=old\n" {
		t.Fatal(got, err)
	}
	for _, change := range []Change{{"1", json.RawMessage(`"yes"`)}, {"2", json.RawMessage(`"9"`)}, {"3", json.RawMessage(`"other"`)}} {
		if _, err := PatchDocument(file, "flag=true\nport=11\nmode=old\n", []Change{change}); err == nil {
			t.Fatal("应拒绝不匹配的字段值", change.ID)
		}
	}
}
