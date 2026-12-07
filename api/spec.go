package api

import (
	_ "embed"

	"github.com/getkin/kin-openapi/openapi3"
)

//go:embed openapi.json
var openAPIJSON string

// OpenAPIJSON 返回本次编译嵌入的契约原文。
func OpenAPIJSON() string { return openAPIJSON }

func GetSpec() (*openapi3.T, error) {
	return openapi3.NewLoader().LoadFromData([]byte(openAPIJSON))
}
