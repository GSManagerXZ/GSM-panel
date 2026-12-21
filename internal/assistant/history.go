package assistant

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
	"github.com/google/uuid"
)

type HistoryEntry struct {
	UserMessage string         `json:"userMessage,omitempty"`
	Messages    []string       `json:"messages,omitempty"`
	Tools       []ToolActivity `json:"tools,omitempty"`
	Links       []PanelLink    `json:"links,omitempty"`
	Notice      string         `json:"notice,omitempty"`
}

type HistorySummary struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	UpdatedAt time.Time `json:"updatedAt"`
}

type HistoryDetail struct {
	HistorySummary
	Entries []HistoryEntry `json:"entries"`
}

func historyAAD(field string, userID int64, id string) []byte {
	return fmt.Appendf(nil, "assistant/history/%s/%d/%s", field, userID, id)
}

func (s *Service) archive(ctx context.Context, c *conversation, id string, entry HistoryEntry) error {
	if entry.UserMessage == "" && len(entry.Messages)+len(entry.Tools)+len(entry.Links) == 0 {
		// 重复发来无法推进对话的请求，不增长归档。
		if entry.Notice == "" || len(c.archive) == 0 || c.archive[len(c.archive)-1].Notice == entry.Notice || len(c.archive) >= 512 {
			return nil
		}
	}
	if c.title == "" {
		c.title = panelLabel(entry.UserMessage)
		if c.title == "" {
			return nil
		}
	}
	c.archive = append(c.archive, entry)
	plain, err := json.Marshal(c.archive)
	if err != nil {
		return err
	}
	defer clear(plain)
	const timeout = 3 * time.Second
	writeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), timeout)
	defer cancel()
	userID := c.owner.UserID
	pruned, err := s.store.SaveAssistantHistory(writeCtx, userID, store.AssistantHistory{
		ID: id, UpdatedAt: time.Now(), Title: s.vault.Seal(nil, nil, []byte(c.title), historyAAD("title", userID, id)),
		Entries: s.vault.Seal(nil, nil, plain, historyAAD("entries", userID, id)),
	})
	if err == nil && len(pruned) != 0 {
		s.mu.Lock()
		for _, old := range pruned {
			delete(s.chats, old)
		}
		s.mu.Unlock()
	}
	return err
}

func (s *Service) historySummary(userID int64, row store.AssistantHistory) HistorySummary {
	view := HistorySummary{ID: row.ID, UpdatedAt: row.UpdatedAt, Title: "无法读取对话标题"}
	if plain, err := s.vault.Open(nil, nil, row.Title, historyAAD("title", userID, row.ID)); err == nil {
		view.Title = string(plain)
		clear(plain)
	}
	return view
}

func (s *Service) ListHistory(ctx context.Context, userID int64) ([]HistorySummary, error) {
	rows, err := s.store.ListAssistantHistory(ctx, userID)
	if err != nil {
		return nil, fault(http.StatusInternalServerError, "读取助手历史列表失败，可重试")
	}
	result := make([]HistorySummary, 0, len(rows))
	for _, row := range rows {
		result = append(result, s.historySummary(userID, row))
	}
	return result, nil
}

func (s *Service) History(ctx context.Context, userID int64, id string) (HistoryDetail, error) {
	if _, err := uuid.Parse(id); err != nil {
		return HistoryDetail{}, fault(http.StatusBadRequest, "历史对话编号无效")
	}
	row, err := s.store.AssistantHistory(ctx, userID, id)
	if errors.Is(err, sql.ErrNoRows) {
		return HistoryDetail{}, fault(http.StatusNotFound, "这条历史对话不存在或已删除，请刷新列表")
	}
	if err != nil {
		return HistoryDetail{}, fault(http.StatusInternalServerError, "读取助手历史对话失败，可重试")
	}
	view := HistoryDetail{HistorySummary: s.historySummary(userID, row)}
	plain, err := s.vault.Open(nil, nil, row.Entries, historyAAD("entries", userID, id))
	defer clear(plain)
	if err != nil || json.Unmarshal(plain, &view.Entries) != nil {
		return HistoryDetail{}, fault(http.StatusInternalServerError, "无法解密或读取这条历史对话，请核对面板备份中的助手密钥；仍可从列表删除")
	}
	return view, nil
}

func (s *Service) DeleteHistory(ctx context.Context, owner Owner, id string) error {
	if _, err := uuid.Parse(id); err != nil {
		return fault(http.StatusBadRequest, "历史对话编号无效")
	}
	userID := owner.UserID
	s.mu.Lock()
	if s.running[userID] {
		s.mu.Unlock()
		return fault(http.StatusConflict, "助手仍在处理请求，请等待结束后再删除历史")
	}
	// 删除和该账号推进会话互斥，防止旧请求在删除后重新写回。
	s.running[userID] = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.running, userID)
		s.mu.Unlock()
	}()
	deleted, err := s.store.DeleteAssistantHistory(ctx, userID, owner.SessionID, id)
	if err != nil {
		return fault(http.StatusInternalServerError, "删除历史对话失败，可重试")
	}
	if !deleted {
		return fault(http.StatusNotFound, "这条历史对话不存在或已删除，请刷新列表")
	}
	s.mu.Lock()
	delete(s.chats, id)
	s.mu.Unlock()
	return nil
}
