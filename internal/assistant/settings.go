package assistant

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"errors"
	"fmt"
	"os"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

type SettingsView struct {
	Configured bool   `json:"configured"`
	Protocol   string `json:"protocol,omitempty"`
	RequestURL string `json:"requestUrl,omitempty"`
	Model      string `json:"model,omitempty"`
	HasAPIKey  bool   `json:"hasApiKey"`
	MCPReady   bool   `json:"mcpReady"`
}

func OpenVault(path string) (cipher.AEAD, error) {
	key, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		key = make([]byte, 32)
		if _, err = rand.Read(key); err != nil {
			return nil, err
		}
		f, createErr := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if createErr != nil {
			return nil, createErr
		}
		_, writeErr := f.Write(key)
		err = errors.Join(writeErr, f.Sync(), f.Close())
	}
	if err != nil {
		return nil, err
	}
	defer clear(key)
	if len(key) != 32 {
		return nil, errors.New("AI 助手密钥文件无法读取：长度不正确，请从备份恢复原文件")
	}
	if err := os.Chmod(path, 0o600); err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCMWithRandomNonce(block)
}

func settingsView(v store.AssistantSettings) SettingsView {
	return SettingsView{v.Generation != 0, v.Protocol, v.RequestURL, v.Model, len(v.ProviderSecret) != 0, v.MCPReady}
}

func (s *Service) Settings(ctx context.Context, userID int64) (SettingsView, error) {
	v, err := s.store.AssistantSettings(ctx, userID)
	view := settingsView(v)
	view.HasAPIKey = view.HasAPIKey && s.canOpen(v.ProviderSecret, providerAAD(userID, v.Protocol, v.RequestURL))
	view.MCPReady = view.MCPReady && s.canOpen(v.MCPSecret, mcpAAD(userID))
	return view, err
}

func (s *Service) canOpen(secret, aad []byte) bool {
	plain, err := s.vault.Open(nil, nil, secret, aad)
	clear(plain)
	return err == nil
}

func providerAAD(userID int64, protocol, requestURL string) []byte {
	return fmt.Appendf(nil, "assistant/provider/%d/%s/%s", userID, protocol, requestURL)
}

func mcpAAD(userID int64) []byte { return fmt.Appendf(nil, "assistant/mcp/%d", userID) }

func (s *Service) SaveSettings(ctx context.Context, owner Owner, in Settings) (SettingsView, string, error) {
	in, err := NormalizeSettings(in)
	if err != nil {
		return SettingsView{}, "", err
	}
	v := store.AssistantSettings{Protocol: in.Protocol, RequestURL: in.RequestURL, Model: in.Model}
	if in.APIKey != "" {
		v.ProviderSecret = s.vault.Seal(nil, nil, []byte(in.APIKey), providerAAD(owner.UserID, in.Protocol, in.RequestURL))
	} else {
		current, err := s.Settings(ctx, owner.UserID)
		if err != nil {
			return SettingsView{}, "", errSaveSettings
		}
		if !current.HasAPIKey {
			return SettingsView{}, "", store.ErrAssistantProviderKey
		}
	}
	v, issued, err := s.store.SaveAssistantSettings(ctx, owner.UserID, owner.SessionID, v, func(secret string) []byte {
		return s.vault.Seal(nil, nil, []byte(secret), mcpAAD(owner.UserID))
	}, func(secret []byte) bool { return s.canOpen(secret, mcpAAD(owner.UserID)) })
	if err != nil && !errors.Is(err, store.ErrAssistantProviderKey) && !errors.Is(err, store.ErrSessionNotFound) {
		return SettingsView{}, "", errSaveSettings
	}
	if !issued {
		return settingsView(v), "", err
	}
	return settingsView(v), v.MCPKeyID, nil
}

var errSaveSettings = errors.New("保存 AI 助手设置失败，请重试")

func IsSettingsStorageError(err error) bool { return errors.Is(err, errSaveSettings) }
