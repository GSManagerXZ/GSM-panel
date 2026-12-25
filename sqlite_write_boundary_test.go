package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// 静态防绕路：只做高信号入口断言；动态 SQL 不强行解释，由物理只读池的回归覆盖。
var (
	sqlReadOnly  = regexp.MustCompile(`(?is)^\s*(select\b|with\b[\s\S]*\bselect\b)`)
	sqlWriteWord = regexp.MustCompile(`(?i)\b(INSERT|UPDATE|DELETE|REPLACE|RETURNING|PRAGMA|CREATE|ALTER|DROP|ATTACH|DETACH|VACUUM)\b`)
)

func TestProductionSQLiteWriteBoundary(t *testing.T) {
	fset := token.NewFileSet()
	opens := 0
	err := filepath.WalkDir(".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if n := d.Name(); p != "." && (strings.HasPrefix(n, ".") || n == "web" || n == "dist" || n == "docs" || n == "vendor" || n == "node_modules") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
			return nil
		}
		rel, dir := filepath.ToSlash(p), path.Dir(filepath.ToSlash(p))
		file, err := parser.ParseFile(fset, rel, nil, 0)
		if err != nil {
			return err
		}
		sqlAlias := map[string]bool{}
		for _, spec := range file.Imports {
			importPath, _ := strconv.Unquote(spec.Path.Value)
			local := path.Base(importPath)
			if spec.Name != nil {
				local = spec.Name.Name
			}
			if importPath == "modernc.org/sqlite" && dir != "internal/paneldb" {
				t.Errorf("%s 导入了 SQLite 驱动；只允许 internal/paneldb 打开 SQLite", fset.Position(spec.Pos()))
			}
			if importPath == "database/sql" && local != "_" {
				sqlAlias[local] = true
			}
		}
		ast.Inspect(file, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			if sel, ok := call.Fun.(*ast.SelectorExpr); ok {
				if x, ok := sel.X.(*ast.Ident); ok && sqlAlias[x.Name] && (sel.Sel.Name == "Open" || sel.Sel.Name == "OpenDB") {
					opens++
					if dir != "internal/paneldb" {
						t.Errorf("%s 调用了 sql.%s；只允许 internal/paneldb 打开 SQLite", fset.Position(call.Pos()), sel.Sel.Name)
					}
				}
			}
			return true
		})
		if dir == "internal/store" || dir == "internal/audit" {
			checkReadPoolAST(t, fset, rel, file)
		}
		if dir == "internal/paneldb" {
			ast.Inspect(file, func(node ast.Node) bool {
				ts, ok := node.(*ast.TypeSpec)
				if !ok || ts.Name.Name != "Tx" {
					return true
				}
				iface, ok := ts.Type.(*ast.InterfaceType)
				if !ok {
					t.Errorf("%s 的 Tx 必须是接口", fset.Position(ts.Pos()))
					return true
				}
				allowed := map[string]bool{"Exec": true, "ExecContext": true, "Query": true, "QueryContext": true, "QueryRow": true, "QueryRowContext": true}
				for _, field := range iface.Methods.List {
					for _, name := range field.Names {
						if !allowed[name.Name] {
							t.Errorf("paneldb.Tx 暴露了 %s；写回调不能自行提交、回滚、开事务或取连接", name.Name)
						}
					}
					if len(field.Names) == 0 {
						t.Errorf("paneldb.Tx 不允许嵌入类型 %s", fset.Position(field.Pos()))
					}
				}
				return true
			})
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if opens < 1 {
		t.Fatal("未发现 internal/paneldb 的 sql.Open/OpenDB")
	}
}

func checkReadPoolAST(t *testing.T, fset *token.FileSet, rel string, file *ast.File) {
	t.Helper()
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		local := map[string]string{} // 只跟踪可直接判定的局部字符串；动态值即放弃。
		ast.Inspect(fn.Body, func(node ast.Node) bool {
			switch v := node.(type) {
			case *ast.AssignStmt:
				for i, lhs := range v.Lhs {
					id, ok := lhs.(*ast.Ident)
					if !ok || len(v.Rhs) != len(v.Lhs) {
						continue
					}
					text, ok := basicSQLString(v.Rhs[i], local)
					if !ok || v.Tok == token.ADD_ASSIGN && local[id.Name] == "" {
						delete(local, id.Name)
					} else if v.Tok == token.ADD_ASSIGN {
						local[id.Name] += text
					} else {
						local[id.Name] = text
					}
				}
			case *ast.CallExpr:
				sel, ok := v.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				pos, method := fset.Position(v.Pos()), sel.Sel.Name
				if renderSimpleExpr(sel.X) == "s.db" {
					switch method {
					case "Exec", "ExecContext", "Prepare", "PrepareContext", "Conn", "Begin":
						t.Errorf("%s:%d：只读连接池 s.db 禁止 %s；写入必须经 s.sql.Write/Exec", rel, pos.Line, method)
					case "BeginTx":
						if len(v.Args) < 2 || !isReadOnlyTxOptions(v.Args[1]) {
							t.Errorf("%s:%d：s.db.BeginTx 只允许显式 &sql.TxOptions{ReadOnly: true}", rel, pos.Line)
						}
					}
				}
				switch method {
				case "Query", "QueryContext", "QueryRow", "QueryRowContext":
					if id, ok := sel.X.(*ast.Ident); ok && id.Name == "tx" {
						return true // Write 回调的 paneldb.Tx 内允许 INSERT/UPDATE…RETURNING。
					}
					idx := 0
					if method == "QueryContext" || method == "QueryRowContext" {
						idx = 1
					}
					if len(v.Args) <= idx {
						return true
					}
					text, ok := basicSQLString(v.Args[idx], local)
					if !ok {
						return true
					}
					single := strings.TrimSuffix(strings.TrimSpace(text), ";")
					if !sqlReadOnly.MatchString(text) || sqlWriteWord.MatchString(text) || strings.Contains(single, ";") {
						t.Errorf("%s:%d：%s 仅允许单条 SELECT/只读语句且不得含 RETURNING 等写关键字：%.120s", rel, pos.Line, method, strings.Join(strings.Fields(text), " "))
					}
				}
			}
			return true
		})
	}
}

func basicSQLString(expr ast.Expr, local map[string]string) (string, bool) {
	switch v := expr.(type) {
	case *ast.BasicLit:
		if v.Kind != token.STRING {
			return "", false
		}
		s, err := strconv.Unquote(v.Value)
		return s, err == nil
	case *ast.Ident:
		s, ok := local[v.Name]
		return s, ok
	case *ast.ParenExpr:
		return basicSQLString(v.X, local)
	case *ast.BinaryExpr:
		if v.Op != token.ADD {
			return "", false
		}
		a, ok := basicSQLString(v.X, local)
		if !ok {
			return "", false
		}
		b, ok := basicSQLString(v.Y, local)
		return a + b, ok
	}
	return "", false
}

func isReadOnlyTxOptions(expr ast.Expr) bool {
	unary, ok := expr.(*ast.UnaryExpr)
	if !ok || unary.Op != token.AND {
		return false
	}
	lit, ok := unary.X.(*ast.CompositeLit)
	if !ok {
		return false
	}
	if sel, ok := lit.Type.(*ast.SelectorExpr); !ok || sel.Sel.Name != "TxOptions" {
		return false
	}
	for _, elt := range lit.Elts {
		kv, ok := elt.(*ast.KeyValueExpr)
		if !ok {
			continue
		}
		key, keyOK := kv.Key.(*ast.Ident)
		val, valOK := kv.Value.(*ast.Ident)
		if keyOK && key.Name == "ReadOnly" && valOK && val.Name == "true" {
			return true
		}
	}
	return false
}

func renderSimpleExpr(expr ast.Expr) string {
	switch v := expr.(type) {
	case *ast.Ident:
		return v.Name
	case *ast.SelectorExpr:
		return renderSimpleExpr(v.X) + "." + v.Sel.Name
	case *ast.ParenExpr:
		return renderSimpleExpr(v.X)
	}
	return "?"
}
