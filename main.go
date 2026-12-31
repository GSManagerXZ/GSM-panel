package main

import (
	"bufio"
	"context"
	"crypto/cipher"
	"crypto/tls"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/GSManagerXZ/GSM-panel/api"
	"github.com/GSManagerXZ/GSM-panel/internal/assistant"
	"github.com/GSManagerXZ/GSM-panel/internal/audit"
	"github.com/GSManagerXZ/GSM-panel/internal/config"
	"github.com/GSManagerXZ/GSM-panel/internal/environments"
	"github.com/GSManagerXZ/GSM-panel/internal/gamepresets"
	"github.com/GSManagerXZ/GSM-panel/internal/instances"
	"github.com/GSManagerXZ/GSM-panel/internal/instancewire"
	"github.com/GSManagerXZ/GSM-panel/internal/nodes"
	"github.com/GSManagerXZ/GSM-panel/internal/nodeupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/runlog"
	"github.com/GSManagerXZ/GSM-panel/internal/server"
	"github.com/GSManagerXZ/GSM-panel/internal/steampics"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/GSManagerXZ/GSM-panel/internal/systemupgrade"
	"github.com/GSManagerXZ/GSM-panel/internal/tasks"
	"github.com/GSManagerXZ/GSM-panel/internal/tunnels"
	"github.com/gin-gonic/gin"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"golang.org/x/term"
)

// Federation 生成的 _virtual_* 分块也是运行时资源，不能按默认规则跳过。
//
//go:embed all:web/dist
var webFiles embed.FS

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "面板操作未完成：%s\n", err)
		os.Exit(1)
	}
}

func run() error {
	args := os.Args[1:]
	if len(args) == 1 && (args[0] == "--help" || args[0] == "-h") {
		fmt.Println("GSManager 面板\n用法：gsm-panel [init-admin [--if-needed [--multi-node]] | reset-admin-password | release-info | probe <PID> <版本>]\n环境变量：GSM_PANEL_LISTEN（仅监听 IPv4 时使用 tcp4://IPv4地址:端口）、GSM_PANEL_DATA_DIR、GSM_PANEL_TLS_CERT、GSM_PANEL_TLS_KEY、GSM_PANEL_EXTERNAL_HTTPS、GSM_PANEL_PUBLIC_ORIGIN、GSM_PANEL_TRUSTED_PROXIES、GSM_PANEL_AUDIT_RETENTION_DAYS、GSM_PANEL_LOG_RETENTION_DAYS")
		return nil
	}
	if len(args) == 1 && args[0] == "release-info" {
		if _, _, err := embeddedWeb(); err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(struct {
			Version                    string `json:"version"`
			Schema                     int    `json:"schema"`
			PanelUpgradeProtocol       int    `json:"panelUpgradeProtocol"`
			PluginSigningProtocol      int    `json:"pluginSigningProtocol"`
			PluginSigningKeyID         string `json:"pluginSigningKeyId,omitempty"`
			StandardDeploymentProtocol int    `json:"standardDeploymentProtocol"`
			MultiNodeBootstrapProtocol int    `json:"multiNodeBootstrapProtocol"`
		}{config.Version, store.SchemaVersion, 1, systemupgrade.PluginSigningProtocol, systemupgrade.BuiltPluginSigningKeyID(), systemupgrade.StandardDeploymentProtocol, 1})
	}
	init := len(args) > 0 && args[0] == "init-admin"
	multiNode := init && len(args) == 3 && args[1] == "--if-needed" && args[2] == "--multi-node"
	ifNeeded := multiNode || init && len(args) == 2 && args[1] == "--if-needed"
	checking := len(args) == 3 && args[0] == "probe"
	requirePublicOrigin := len(args) == 2 && args[0] == "check-network" && args[1] == "--public-origin"
	validateNetwork := len(args) == 1 && args[0] == "check-network" || requirePublicOrigin
	registerNode := len(args) == 1 && args[0] == "register-local-node"
	resetAdmin := len(args) == 1 && args[0] == "reset-admin-password"
	if len(args) > 0 && !(init && len(args) == 1 || ifNeeded || checking || validateNetwork || registerNode || resetAdmin) {
		return fmt.Errorf("参数不受支持，请使用 --help")
	}
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	if init {
		return initAdmin(cfg, ifNeeded, multiNode, os.Stdin, os.Stdout)
	}
	if resetAdmin {
		fd := int(os.Stdin.Fd())
		if !term.IsTerminal(fd) {
			return errors.New("重置管理员密码需要交互终端，请从本机安装管理入口重试")
		}
		return resetAdminPassword(cfg, os.Stdin, os.Stdout, os.Stderr, func() ([]byte, error) {
			return readMaskedPassword(fd, os.Stdin, os.Stdout)
		})
	}
	if checking {
		return probe(cfg, args[1], args[2])
	}
	if registerNode {
		return registerLocalNode(cfg, os.Stdin, os.Stdout, os.Stderr)
	}
	if validateNetwork {
		if requirePublicOrigin && cfg.PublicOrigin == "" {
			return errors.New("缺少面板外部访问地址，请填写后重试")
		}
		if cfg.NativeHTTPS() {
			if _, err := tls.LoadX509KeyPair(cfg.TLSCert, cfg.TLSKey); err != nil {
				return fmt.Errorf("无法读取配置的面板证书和私钥：%w", err)
			}
		}
		return nil
	}
	if err := waitForManagedStart(); err != nil {
		return err
	}
	logs, err := runlog.Open(filepath.Join(cfg.DataDir, "backend-logs"), cfg.LogRetentionDays)
	if err != nil {
		return err
	}
	defer func() {
		if err := logs.Close(); err != nil {
			fmt.Fprintln(os.Stderr, err)
		}
	}()
	logger := newLogger(logs)
	// SQLite 数据库层的慢写和 WAL 回退诊断使用同一运行日志。
	slog.SetDefault(logger)
	if err := servePanel(cfg, logs, logger); err != nil {
		logger.Error("面板无法继续运行", "error", err)
		return err
	}
	return nil
}

func servePanel(cfg config.Config, logs *runlog.Writer, logger *slog.Logger) error {
	static, webBuildMeta, err := embeddedWeb()
	if err != nil {
		return err
	}
	data, err := store.Open(cfg.DatabasePath())
	if err != nil {
		return err
	}
	defer data.Close()
	if err := data.InterruptUnfinishedTasks(context.Background()); err != nil {
		return err
	}
	history, err := audit.Open(filepath.Join(cfg.DataDir, "audit.sqlite"), time.Duration(cfg.AuditRetentionDays)*24*time.Hour)
	if err != nil {
		return err
	}
	defer history.Close()
	upgradeManager, err := systemupgrade.OpenManager(filepath.Join(cfg.DataDir, "system-upgrade"))
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	taskRunner := tasks.NewRunner(ctx, data, history, logger)
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := taskRunner.Shutdown(shutdownCtx); err != nil {
			logger.Warn("等待面板异步任务退出超时，未结束状态将在下次启动时核对", "error", err)
		}
	}()
	var updater *systemupgrade.Updater
	if !cfg.ImageManaged {
		updater, err = systemupgrade.OpenUpdater(os.Getenv(systemupgrade.UpdaterDirEnv))
		if err != nil {
			logger.Warn("面板更新执行器不可用，仍支持离线包只读预检", "error", err)
		}
	}
	policyPath := os.Getenv(systemupgrade.PluginPolicyPathEnv)
	signing := systemupgrade.NewPluginSigning(data, systemupgrade.ReleasePublicKeyHex, policyPath)
	deployment := systemupgrade.NewDeploymentPolicy(policyPath)
	if deployment.Mode() == systemupgrade.DeploymentUnavailable {
		logger.Warn("无法核实部署策略，产品在线安装和更新不可用")
	}
	nodeService := nodes.New(data)
	nodeUpdates := nodeupgrade.New(data, history, nodeService.Access, signing, deployment)
	agentWire := instancewire.New(nodeService.Access)
	instanceService := instances.New(data, agentWire, history, logger)
	instanceService.ConfigureMinecraftMarket(os.Getenv("GSM_PANEL_CURSEFORGE_API_KEY"))
	if os.Getenv("GSM_STEAM_CM_DISABLE") != "1" {
		cm := steampics.NewClient(steampics.Options{})
		defer cm.Close()
		instanceService.SetSteamBranchFastFetcher(cm)
	}
	environmentService := environments.New(data, agentWire, history, logger, cfg.DataDir)
	tunnelService := tunnels.New(data, instanceService, agentWire, history, logger)
	if err := instanceService.ConfigureSteamCatalog(cfg.DataDir); err != nil {
		logger.Warn("Steam 部署清单不可用，修复文件后可继续部署新游戏", "error", err)
	}
	presetService := gamepresets.New(data)
	app := &server.Server{Instances: instanceService, Environments: environmentService, Tunnels: tunnelService, GamePresets: presetService, Store: data, Tasks: taskRunner, SystemUpgrade: upgradeManager, PanelUpdater: updater, PluginSigning: signing, Deployment: deployment, Nodes: nodeService, NodeUpgrade: nodeUpdates, Audit: history, RunLog: logs, Logger: logger, Version: cfg.Version, WebReady: true, HTTPS: cfg.HTTPS(), PublicOrigin: cfg.PublicOrigin, ImageManaged: cfg.ImageManaged}
	nodesDone, nodeUpdatesDone := make(chan struct{}), make(chan struct{})
	go func() { defer close(nodesDone); nodeService.Run(ctx) }()
	go func() { defer close(nodeUpdatesDone); nodeUpdates.Run(ctx) }()
	instanceDone, environmentsDone, tunnelsDone := make(chan struct{}), make(chan struct{}), make(chan struct{})
	go func() { defer close(instanceDone); instanceService.Run(ctx) }()
	go func() { defer close(environmentsDone); environmentService.Run(ctx) }()
	go func() { defer close(tunnelsDone); tunnelService.Run(ctx) }()
	defer func() {
		stop()
		<-tunnelsDone
		<-environmentsDone
		<-instanceDone
		<-nodeUpdatesDone
		<-nodesDone
	}()
	if updater != nil || upgradeManager != nil {
		applicationDone := make(chan struct{})
		go func() {
			defer close(applicationDone)
			ticker := time.NewTicker(2 * time.Second)
			defer ticker.Stop()
			for {
				app.ReconcilePanelUpgrade(ctx)
				app.ReconcileReleaseUpgrades(ctx)
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
				}
			}
		}()
		defer func() { stop(); <-applicationDone }()
	}
	gin.SetMode(gin.ReleaseMode)
	vault, err := assistant.OpenVault(filepath.Join(cfg.DataDir, "assistant-seal.key"))
	if err != nil {
		logger.Warn("AI 助手的密钥存储不可用，其他面板功能不受影响", "error", err)
	}
	router, err := newPanelRouterWithAssistant(app, static, cfg.TrustedProxies, vault, assistant.NewProvider())
	if err != nil {
		return err
	}
	prunePanelHistory(ctx, history, logs, logger)
	maintenance := make(chan struct{})
	go func() {
		defer close(maintenance)
		ticker := time.NewTicker(time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				prunePanelHistory(ctx, history, logs, logger)
			}
		}
	}()
	defer func() { stop(); <-maintenance }()

	httpServer := &http.Server{
		BaseContext:       func(net.Listener) context.Context { return ctx },
		Addr:              cfg.Listen,
		Handler:           router,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelWarn),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	shutdownDone := make(chan error, 1)
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		shutdownDone <- httpServer.Shutdown(shutdownCtx)
	}()
	listener, err := net.Listen(cfg.ListenNetwork, cfg.Listen)
	if err != nil {
		return fmt.Errorf("启动面板监听失败：%w", err)
	}
	defer listener.Close()
	logger.Info("启动面板监听", "version", cfg.Version, "scheme", scheme(cfg.NativeHTTPS()), "listen", cfg.Listen, "network", cfg.ListenNetwork,
		"webContract", webBuildMeta.UIContractVersion, "webSrcSha", webBuildMeta.SrcSHA256[:12], "webBuiltAt", webBuildMeta.BuiltAt)
	var serveErr error
	if cfg.NativeHTTPS() {
		serveErr = httpServer.ServeTLS(listener, cfg.TLSCert, cfg.TLSKey)
	} else {
		serveErr = httpServer.Serve(listener)
	}
	if errors.Is(serveErr, http.ErrServerClosed) {
		if err := <-shutdownDone; err != nil {
			return errors.Join(fmt.Errorf("等待面板请求退出超时：%w", err), httpServer.Close())
		}
		logger.Info("面板已停止")
		return nil
	}
	return fmt.Errorf("启动面板监听失败：%w", serveErr)
}

func newPanelRouter(app *server.Server, static fs.FS, proxies []string) (*gin.Engine, error) {
	return newPanelRouterWithAssistant(app, static, proxies, nil, nil)
}

func newPanelRouterWithAssistant(app *server.Server, static fs.FS, proxies []string, vault cipher.AEAD, model assistant.Model) (*gin.Engine, error) {
	router := gin.New()
	router.RemoteIPHeaders = []string{"X-Forwarded-For"}
	if err := router.SetTrustedProxies(proxies); err != nil {
		return nil, fmt.Errorf("配置可信反向代理失败：%w", err)
	}
	router.Use(gin.CustomRecoveryWithWriter(nil, func(c *gin.Context, _ any) {
		// 不输出 panic 值或原始请求，这些内容可能含凭据。
		app.Logger.Error("处理面板请求时发生异常", "route", c.FullPath())
		c.AbortWithStatusJSON(http.StatusInternalServerError, api.ErrorResponse{Error: "处理面板请求时发生异常"})
	}))
	router.Use(func(c *gin.Context) {
		c.Header("X-Content-Type-Options", "nosniff")
		c.Header("X-Frame-Options", "DENY")
		if c.Request.URL.Path == "/api/v1/health" {
			if owner := healthOwner(c.Request.RemoteAddr); owner != "" {
				c.Header("X-GSM-Panel-Pid", owner)
			}
		}
		if strings.HasPrefix(c.Request.URL.Path, "/api/") || c.Request.URL.Path == "/mcp" {
			c.Header("Cache-Control", "no-store")
		}
		if expected, ok := c.Request.Context().Value(mcpRouteKey{}).(string); ok && expected != c.FullPath() {
			c.AbortWithStatusJSON(http.StatusBadRequest, api.ErrorResponse{Error: "路径参数不匹配所选 MCP 操作，请修正后重试"})
			return
		}
		c.Next()
		if c.Writer.Status() >= http.StatusInternalServerError {
			app.Logger.Error("面板请求未完成", "route", c.FullPath(), "status", c.Writer.Status())
		}
	})
	api.RegisterHandlersWithOptions(router, app, api.GinServerOptions{ErrorHandler: func(c *gin.Context, _ error, status int) {
		c.AbortWithStatusJSON(status, api.ErrorResponse{Error: "请求参数格式不正确，请修正后重试"})
	}})
	mcpServer, tools, err := newMCPServer(app, router)
	if err != nil {
		return nil, err
	}
	app.MCPTools = tools
	mcpHandler := mcp.NewStreamableHTTPHandler(func(_ *http.Request) *mcp.Server { return mcpServer }, &mcp.StreamableHTTPOptions{
		Stateless:                    true,
		JSONResponse:                 true,
		MaxRequestBodyBytes:          1 << 20,
		PropagateRequestCancellation: true,
	})
	if vault != nil {
		panelTools, err := assistantToolDefinitions()
		if err != nil {
			return nil, err
		}
		app.Assistant = assistant.New(app.Store, vault, model, assistantMCPBridge(app.Store, mcpHandler), panelTools, assistantMCPSkill)
	}
	protectedMCP := apiKeyHandler(app, mcpHandler)
	serveMCP := func(c *gin.Context) {
		ctx := context.WithValue(c.Request.Context(), mcpIPKey{}, c.ClientIP())
		protectedMCP.ServeHTTP(c.Writer, c.Request.WithContext(ctx))
	}
	router.POST("/mcp", serveMCP)
	router.GET("/mcp", serveMCP)
	router.DELETE("/mcp", serveMCP)
	router.NoRoute(func(c *gin.Context) {
		serveWeb(c, static)
	})

	return router, nil
}

const requiredUIContractVersion = 2

type embeddedWebBuildMeta struct {
	UIContractVersion int    `json:"uiContractVersion"`
	SrcSHA256         string `json:"srcSha256"`
	BuiltAt           string `json:"builtAt"`
}

func embeddedWeb() (fs.FS, embeddedWebBuildMeta, error) {
	static, err := fs.Sub(webFiles, "web/dist")
	if err != nil {
		return nil, embeddedWebBuildMeta{}, fmt.Errorf("读取前端资源失败：%w", err)
	}
	meta, err := checkWebFS(static)
	if err != nil {
		return nil, meta, fmt.Errorf("%w，请先在 web/ 执行 npm run build 再重新编译面板", err)
	}
	return static, meta, nil
}

func checkWebFS(static fs.FS) (embeddedWebBuildMeta, error) {
	var meta embeddedWebBuildMeta
	for _, name := range []string{"index.html", "remote/remoteEntry.js"} {
		info, err := fs.Stat(static, name)
		if err != nil {
			return meta, fmt.Errorf("缺少前端启动资源 %s：%w", name, err)
		}
		if !info.Mode().IsRegular() || info.Size() == 0 {
			return meta, fmt.Errorf("前端启动资源 %s 不是有效文件", name)
		}
	}
	data, err := fs.ReadFile(static, "build-meta.json")
	if err != nil {
		return meta, fmt.Errorf("读取前端 build-meta.json 失败：%w", err)
	}
	if err := json.Unmarshal(data, &meta); err != nil {
		return meta, fmt.Errorf("解析前端 build-meta.json 失败：%w", err)
	}
	if !regexp.MustCompile(`^[0-9a-f]{64}$`).MatchString(meta.SrcSHA256) {
		return meta, errors.New("前端 build-meta.json 的 srcSha256 必须为 64 位小写十六进制")
	}
	if meta.UIContractVersion < requiredUIContractVersion {
		return meta, fmt.Errorf("前端 uiContractVersion 为 %d，最低要求为 %d", meta.UIContractVersion, requiredUIContractVersion)
	}
	return meta, nil
}

func initAdmin(cfg config.Config, ifNeeded, multiNode bool, in *os.File, out io.Writer) error {
	data, err := store.Open(cfg.DatabasePath())
	if err != nil {
		return err
	}
	defer data.Close()
	initialized, err := data.Initialized()
	if err != nil {
		return err
	}
	if initialized {
		if ifNeeded {
			return nil
		}
		return store.ErrAlreadyInitialized
	}
	reader := bufio.NewReader(in)
	fd := int(in.Fd())
	interactive := term.IsTerminal(fd)
	if interactive {
		fmt.Fprint(out, "管理员用户名：")
	}
	username, err := reader.ReadString('\n')
	if err != nil {
		return fmt.Errorf("读取管理员用户名失败：%w", err)
	}
	var passwordBytes []byte
	if interactive {
		fmt.Fprint(out, "管理员密码：")
		passwordBytes, err = term.ReadPassword(fd)
		fmt.Fprintln(out)
	} else {
		passwordBytes, err = reader.ReadBytes('\n')
	}
	defer clear(passwordBytes)
	if err != nil {
		return fmt.Errorf("读取管理员密码失败：%w", err)
	}
	password := strings.TrimRight(string(passwordBytes), "\r\n")
	create := data.CreateAdmin
	if multiNode {
		create = data.CreateMultiNodeAdmin
	}
	if err := create(username, password); err != nil {
		if ifNeeded && errors.Is(err, store.ErrAlreadyInitialized) {
			return nil
		}
		return err
	}
	fmt.Fprintln(out, "管理员初始化完成，请启动面板后登录。")
	return nil
}

func apiKeyHandler(app *server.Server, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, err := server.AuthenticateAPIKeyHeader(r.Header.Get("Authorization"), app.Store)
		if errors.Is(err, store.ErrKeyNotFound) {
			http.Error(w, "API Key 无效或已撤销", http.StatusUnauthorized)
			return
		}
		if err != nil {
			http.Error(w, "验证 API Key 失败，可重试", http.StatusInternalServerError)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func serveWeb(c *gin.Context, files fs.FS) {
	requested := strings.TrimPrefix(path.Clean(c.Request.URL.Path), "/")
	if requested == "" || requested == "." {
		requested = "index.html"
	}
	if strings.HasPrefix(requested, "api/") || strings.HasPrefix(requested, "mcp") {
		c.AbortWithStatus(http.StatusNotFound)
		return
	}
	if strings.HasPrefix(requested, "remote/") {
		if requested != "remote/remoteEntry.js" && !strings.HasPrefix(requested, "remote/assets/") {
			c.AbortWithStatus(http.StatusNotFound)
			return
		}
		if _, err := fs.Stat(files, requested); err != nil {
			c.AbortWithStatus(http.StatusNotFound)
			return
		}
	} else if _, err := fs.Stat(files, requested); err != nil {
		requested = "index.html"
	}
	data, err := fs.ReadFile(files, requested)
	if err != nil {
		c.String(http.StatusNotFound, "前端资源不存在：%s", requested)
		return
	}
	extension := strings.ToLower(path.Ext(requested))
	contentType := mime.TypeByExtension(extension)
	// .js/.mjs/.map 显式固定 Content-Type，避免宿主系统（如 Windows 注册表或
	// /etc/mime.types）覆盖 Go 标准库默认值导致 MIME 漂移（RFC 9239）。
	switch extension {
	case ".js", ".mjs":
		contentType = "text/javascript; charset=utf-8"
	case ".map":
		contentType = "application/json; charset=utf-8"
	}
	if contentType == "" {
		switch extension {
		case ".wasm":
			contentType = "application/wasm"
		case ".woff2":
			contentType = "font/woff2"
		case ".woff":
			contentType = "font/woff"
		case ".ttf":
			contentType = "font/ttf"
		default:
			contentType = "application/octet-stream"
		}
	}
	if strings.HasPrefix(contentType, "text/") && !strings.Contains(contentType, "charset=") {
		contentType += "; charset=utf-8"
	}
	if strings.HasPrefix(requested, "assets/") || strings.HasPrefix(requested, "remote/assets/") {
		c.Header("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		c.Header("Cache-Control", "no-cache")
	}
	c.Data(http.StatusOK, contentType, data)
}

func scheme(https bool) string {
	if https {
		return "https"
	}
	return "http"
}
