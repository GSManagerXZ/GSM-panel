package assistant

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
)

type directoryDefault struct {
	NodeID, OS, BasePath, FileRoot                        string
	SuggestedPath, SuggestedFilePath, DirectoryGeneration string
	DirectoryBinding                                      bool
}

func directoryDefaultField(name string) string {
	switch name {
	case "deployMinecraftGame", "deployMinecraftBedrockServer", "deploySteamGame":
		return "directory"
	case "createInstance":
		return "workDir"
	}
	return ""
}

func withAssistantDirectoryDefault(tool Tool) Tool {
	field := directoryDefaultField(tool.Name)
	if field == "" {
		return tool
	}
	var schema map[string]any
	if json.Unmarshal(tool.Schema, &schema) != nil {
		return tool
	}
	properties, _ := schema["properties"].(map[string]any)
	body, _ := properties["body"].(map[string]any)
	if required, ok := body["required"].([]any); ok {
		body["required"] = slices.DeleteFunc(required, func(v any) bool { return v == field || field == "workDir" && v == "createDirectory" })
		tool.Schema = json.RawMessage(toolOutput(schema))
		tool.Description += " 未指定工作目录时省略此字段，由面板选择该节点的独立目录并在审批中展示；destination=template 时不提交目录字段，模板目录由服务端在模板根下创建。"
	}
	return tool
}

// 独占目录由既有节点选项生成。只在目录未指定时补齐，在审批前固定并展示，不改已有实例的路径。
func (s *Service) applyDirectoryDefault(ctx context.Context, binding Binding, c *conversation, call *ToolCall, in panelArguments, redact func(string) string) (directory string, message string) {
	key := directoryDefaultField(call.Name)
	if key == "" {
		return "", ""
	}
	// 模板部署不创建实例目录：目的地为 template 时不得把自动工作目录、视图或授权代次写进请求。
	if destination, _ := in.Body["destination"].(string); key == "directory" && destination == "template" {
		return "", ""
	}
	if raw, exists := in.Body[key]; exists && raw != "" {
		return "", ""
	}
	if in.Body == nil {
		return "", "缺少创建或部署参数，未提交。"
	}
	node, _ := in.Body["nodeId"].(string)
	if !validPanelID(node) {
		return "", "需要先明确目标节点才能选择默认工作目录；不要猜测节点或路径。"
	}
	if view, _ := in.Body["directoryView"].(string); view != "" || in.Body["directoryGeneration"] != nil {
		return "", "自动工作目录不接受自定目录视图或代次；请省略这两个字段，或填写用户指定的完整路径。"
	}
	if key == "workDir" && in.Body["createDirectory"] == false {
		return "", "本次要求不新建目录，但没有指定现有工作目录；请核对该要求，使用自动目录时允许新建。"
	}
	// 空值和省略语义相同，应沿用本轮原目录，不能绕过同一请求的去重。
	delete(in.Body, key)
	delete(in.Body, "directoryView")
	if key == "workDir" {
		in.Body["createDirectory"] = true
	}
	cacheKey := decisionKey(ToolCall{Name: call.Name, Arguments: json.RawMessage(toolOutput(in))})
	d, ok := c.directories[cacheKey]
	if !ok {
		const optionsTool = "getNodeInstanceOptions"
		out := s.queryPanel(ctx, binding, optionsTool, json.RawMessage(toolOutput(map[string]any{"pathParams": map[string]string{"nodeId": node}})))
		if out.HTTPStatus == http.StatusUnauthorized || out.HTTPStatus == http.StatusForbidden {
			return "", "当前登录或账号权限不足，无法读取目标节点的默认目录；未发起部署或创建审批。"
		}
		if out.HTTPStatus != http.StatusOK || out.Truncated || json.Unmarshal(out.Body, &d) != nil || d.NodeID != node || strings.TrimSpace(d.BasePath) == "" ||
			(key == "workDir" && !d.DirectoryBinding) {
			return "", "目标节点未返回可用的默认工作目录（请核对目录起点、文件能力和权限）；仅在无法得到建议时询问用户，未提交。"
		}
	}
	switch {
	case d.OS == "linux" && d.DirectoryBinding && d.FileRoot == "/" && d.DirectoryGeneration != "" &&
		strings.HasPrefix(d.SuggestedFilePath, "/") && d.SuggestedFilePath != "/" && redact(d.DirectoryGeneration) == d.DirectoryGeneration:
		directory = d.SuggestedFilePath
		in.Body["directoryView"], in.Body["directoryGeneration"] = "file", d.DirectoryGeneration
	case d.OS == "windows":
		directory = d.SuggestedPath
	}
	if directory == "" || redact(directory) != directory {
		return "", "目标节点没有可核实的独立建议目录；请检查节点目录起点或指定路径，未提交。"
	}
	in.Body[key] = directory
	encoded := json.RawMessage(toolOutput(in))
	if len(encoded) > 16<<10 {
		return "", "补充工作目录后的请求超过工具参数限制，未提交。"
	}
	if c.directories == nil {
		c.directories = make(map[string]directoryDefault)
	}
	c.directories[cacheKey] = d
	call.Arguments = encoded
	return directory, ""
}
