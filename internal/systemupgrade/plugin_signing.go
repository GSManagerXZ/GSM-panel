package systemupgrade

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"sync"
	"time"

	"filippo.io/edwards25519"
	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

const (
	PluginPolicyPathEnv   = "GSM_PANEL_PLUGIN_POLICY_PATH"
	PluginSigningProtocol = 1
	pluginChallengeWait   = 10 * time.Second
	pluginChallengeTTL    = 2 * time.Minute

	deploymentPolicyReason = "由于环境安全因素，此部署已禁用未签名插件安装。"
)

// ReleasePublicKeyHex 由正式发行构建的链接参数写入；不读取运行时环境或包内的信任根。
var ReleasePublicKeyHex string

var (
	ErrPluginChallenge         = errors.New("确认未等待满 10 秒、已取消、已过期或不属于当前会话，请重新确认")
	ErrPluginAlreadyEnabled    = errors.New("未签名插件安装已开启，请刷新当前设置")
	ErrPluginChallengeBusy     = errors.New("待确认请求过多，请稍后重试")
	ErrPluginEnableUnavailable = errors.New("此部署当前不能开启未签名插件安装")
	ErrPluginPolicyUnavailable = errors.New("无法核实面板的插件来源策略；未开启未签名安装，请检查部署配置后重试")
)

type PluginPolicy struct {
	AllowUnsigned     bool   `json:"allowUnsigned"`
	CanEnableUnsigned bool   `json:"canEnableUnsigned"`
	DisabledReason    string `json:"disabledReason,omitempty"`
	TrustedKeyID      string `json:"trustedKeyId,omitempty"`
	Revision          int64  `json:"-"`
}

func (p PluginPolicy) UnavailableMessage() string {
	switch p.DisabledReason {
	case "deploymentPolicy":
		return deploymentPolicyReason
	case "trustUnavailable":
		return "此面板构建没有有效的发行公钥；请安装正式签名版本"
	case "policyUnavailable":
		return ErrPluginPolicyUnavailable.Error()
	default:
		return "面板未开启未签名插件安装"
	}
}

type PluginChallenge struct {
	ID        string    `json:"challengeId"`
	WaitMS    int64     `json:"waitMs"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type pendingPluginChallenge struct {
	PluginChallenge
	notBefore time.Time
	revision  int64
}

type PluginSigning struct {
	db      *store.Store
	key     []byte
	lock    func() (bool, error)
	now     func() time.Time
	mu      sync.Mutex
	pending map[[32]byte]pendingPluginChallenge
}

func NewPluginSigning(db *store.Store, publicKeyHex, lockPath string) *PluginSigning {
	return &PluginSigning{
		db: db, key: pluginPublicKey(publicKeyHex), now: time.Now,
		lock:    func() (bool, error) { return pluginDeploymentLocked(lockPath) },
		pending: make(map[[32]byte]pendingPluginChallenge),
	}
}

func pluginPublicKey(raw string) []byte {
	key, err := hex.DecodeString(raw)
	if err != nil || len(key) != 32 {
		return nil
	}
	point, err := new(edwards25519.Point).SetBytes(key)
	if err != nil || !bytes.Equal(point.Bytes(), key) {
		return nil
	}
	cofactored := new(edwards25519.Point).MultByCofactor(point)
	if cofactored.Equal(edwards25519.NewIdentityPoint()) == 1 {
		return nil
	}
	// 先清除小阶分量，再在主阶子群中还原 8 倍点；结果必须与原公钥相同。
	eight := [32]byte{8}
	scalar, _ := new(edwards25519.Scalar).SetCanonicalBytes(eight[:])
	if cofactored.ScalarMult(scalar.Invert(scalar), cofactored).Equal(point) != 1 {
		return nil
	}
	return key
}

func BuiltPluginSigningKeyID() string {
	if key := pluginPublicKey(ReleasePublicKeyHex); len(key) != 0 {
		return keyID(key)
	}
	return ""
}

func (s *PluginSigning) TrustedKeyID() string {
	if s == nil || len(s.key) == 0 {
		return ""
	}
	return keyID(s.key)
}

func (s *PluginSigning) Policy(ctx context.Context) PluginPolicy {
	p := PluginPolicy{TrustedKeyID: s.TrustedKeyID()}
	if s == nil {
		p.DisabledReason = "policyUnavailable"
		return p
	}
	locked, err := s.lock()
	switch {
	case locked:
		p.DisabledReason = "deploymentPolicy"
	case err != nil:
		p.DisabledReason = "policyUnavailable"
	case p.TrustedKeyID == "":
		p.DisabledReason = "trustUnavailable"
	default:
		current, err := s.db.PluginSigningPolicy(ctx)
		if err != nil {
			p.DisabledReason = "policyUnavailable"
		} else {
			p.Revision, p.CanEnableUnsigned = current.Revision, true
			p.AllowUnsigned = current.AllowUnsigned && current.TrustKeyID == p.TrustedKeyID
		}
	}
	return p
}

func (s *PluginSigning) Challenge(ctx context.Context, session string) (PluginChallenge, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.Policy(ctx)
	if !p.CanEnableUnsigned || p.AllowUnsigned {
		if p.AllowUnsigned {
			return PluginChallenge{}, ErrPluginAlreadyEnabled
		}
		return PluginChallenge{}, ErrPluginEnableUnavailable
	}
	now := s.now()
	for k, c := range s.pending {
		if !now.Before(c.ExpiresAt) || c.revision != p.Revision {
			delete(s.pending, k)
		}
	}
	hash := sha256.Sum256([]byte(session))
	if _, exists := s.pending[hash]; !exists && len(s.pending) >= 256 {
		return PluginChallenge{}, ErrPluginChallengeBusy
	}
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return PluginChallenge{}, ErrPluginPolicyUnavailable
	}
	challenge := PluginChallenge{ID: hex.EncodeToString(id[:]), WaitMS: pluginChallengeWait.Milliseconds(), ExpiresAt: now.Add(pluginChallengeTTL)}
	s.pending[hash] = pendingPluginChallenge{PluginChallenge: challenge, notBefore: now.Add(pluginChallengeWait), revision: p.Revision}
	return challenge, nil
}

func (s *PluginSigning) Cancel(session, id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	hash := sha256.Sum256([]byte(session))
	if pending, ok := s.pending[hash]; ok && pending.ID == id {
		delete(s.pending, hash)
	}
}

func (s *PluginSigning) Set(ctx context.Context, userID int64, session string, allow bool, id string) (PluginPolicy, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.Policy(ctx)
	if allow {
		if !p.CanEnableUnsigned {
			return p, false, ErrPluginEnableUnavailable
		}
		hash, now := sha256.Sum256([]byte(session)), s.now()
		pending, ok := s.pending[hash]
		if !ok || pending.ID != id || pending.revision != p.Revision || now.Before(pending.notBefore) || !now.Before(pending.ExpiresAt) {
			return p, false, ErrPluginChallenge
		}
		delete(s.pending, hash)
	}
	_, changed, err := s.db.SetPluginSigningPolicy(ctx, userID, session, allow, p.Revision, p.TrustedKeyID)
	if err != nil {
		return p, false, err
	}
	clear(s.pending)
	return s.Policy(ctx), changed, nil
}
