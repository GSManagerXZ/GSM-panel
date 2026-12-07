package main

import (
	"log/slog"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/config"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/getkin/kin-openapi/openapi3"
	"github.com/gin-gonic/gin"
)

func TestOpenAPIReflectsRegisteredREST(t *testing.T) {
	source, err := os.ReadFile("api/openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	if string(source) != api.OpenAPIJSON() {
		t.Fatal("嵌入文档不同于契约源文件")
	}
	spec, err := api.GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	if err := spec.Validate(t.Context()); err != nil {
		t.Fatalf("OpenAPI 契约无效：%v", err)
	}
	if spec.Info.Version != config.Version {
		t.Fatalf("文档版本 %s 与面板版本 %s 不一致", spec.Info.Version, config.Version)
	}

	gin.SetMode(gin.TestMode)
	router, err := newPanelRouter(&server.Server{Logger: slog.New(slog.DiscardHandler)}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	ginParam := regexp.MustCompile(`:([^/]+)`)
	registered := map[string]bool{}
	for _, route := range router.Routes() {
		if strings.HasPrefix(route.Path, "/api/") {
			registered[route.Method+" "+ginParam.ReplaceAllString(route.Path, `{$1}`)] = true
		}
	}
	checkParam := func(where string, parameter *openapi3.ParameterRef) {
		if p := parameter.Value; p == nil || strings.TrimSpace(p.Description) == "" {
			t.Errorf("%s 有参数缺少用途说明：%+v", where, parameter)
		}
	}
	for path, item := range spec.Paths.Map() {
		for _, parameter := range item.Parameters {
			checkParam(path, parameter)
		}
		for method, operation := range item.Operations() {
			name := method + " " + path
			if !registered[name] {
				t.Errorf("契约中的 %s 未注册到服务端，请重生成路由", name)
			}
			delete(registered, name)
			if strings.TrimSpace(operation.Summary) == "" || strings.TrimSpace(operation.Description) == "" {
				t.Errorf("%s 缺少接口摘要或用途说明", name)
			}
			for _, parameter := range operation.Parameters {
				checkParam(name, parameter)
			}
			if body := operation.RequestBody; body != nil {
				for mediaType, media := range body.Value.Content {
					checkOpenAPIFields(t, name+" "+mediaType, media.Schema)
				}
			}
		}
	}
	for name := range registered {
		t.Errorf("已注册接口 %s 未纳入文档", name)
	}
	for name, schema := range spec.Components.Schemas {
		checkOpenAPIFields(t, name, schema)
	}
}

func checkOpenAPIFields(t *testing.T, name string, schema *openapi3.SchemaRef) {
	t.Helper()
	if schema == nil || schema.Value == nil {
		return
	}
	for field, property := range schema.Value.Properties {
		if property.Value == nil || (strings.TrimSpace(property.Value.Description) == "" && property.Ref == "") {
			t.Errorf("%s.%s 缺少字段说明", name, field)
		}
	}
}
