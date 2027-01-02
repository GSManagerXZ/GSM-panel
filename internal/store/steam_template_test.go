package store

import (
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestFinishTemplateDeploymentCommitsReceiptAndTemplateTogether(t *testing.T) {
	ctx := t.Context()
	db, err := Open(filepath.Join(t.TempDir(), "panel.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	node := Node{ID: "node-1", Name: "节点"}
	if err := db.AddNode(ctx, node, time.Now()); err != nil {
		t.Fatal(err)
	}
	n, err := db.Node(ctx, node.ID)
	if err != nil {
		t.Fatal(err)
	}
	insert := func(id string) SteamRow {
		row := SteamRow{ID: id, NodeID: node.ID, Status: "savingInstance", Registration: n.Registration, Data: []byte(`{"phase":"savingInstance"}`)}
		if err := db.InsertSteamOperation(ctx, row, nil, ""); err != nil {
			t.Fatal(err)
		}
		got, err := db.SteamOperation(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	template := func(id, registration string) InstanceTemplateRow {
		return InstanceTemplateRow{ID: id, NodeID: node.ID, Registration: registration, Name: "模板 " + id,
			WorkDir: "/base/.gsm-instance-templates/" + node.ID + "/" + id, Status: "ready", Version: 1,
			UpdatedAt: time.Unix(1700000000, 0).UTC(), Data: []byte(`{"source":{"kind":"steam"}}`)}
	}
	accept := func(row SteamRow) SteamRow {
		row.Status, row.Data = "succeeded", []byte(`{"phase":"succeeded"}`)
		return row
	}

	// 登记不一致：不能登记模板，原回执保持未终态供按原号核对。
	stale := insert("stale")
	if err := db.FinishTemplateDeployment(ctx, accept(stale), template("stale", "registration-changed")); !errors.Is(err, ErrDeploymentNodeChanged) {
		t.Fatalf("登记变化必须整体回滚：%v", err)
	}
	got, err := db.SteamOperation(ctx, "stale")
	if err != nil || got.Status != "savingInstance" || string(got.Data) != `{"phase":"savingInstance"}` {
		t.Fatalf("回滚后回执不应变为成功：%+v %v", got, err)
	}
	if _, err := db.InstanceTemplate(ctx, node.ID, "stale"); err == nil {
		t.Fatal("登记失效时不得登记模板")
	}

	// 版本不一致（另一写入已更新回执）：不登记模板。
	busy := insert("busy")
	attempt := accept(busy)
	if err := db.FinishTemplateDeployment(ctx, attempt, template("busy", n.Registration)); err != nil {
		t.Fatal(err)
	}
	if err := db.FinishTemplateDeployment(ctx, attempt, template("busy", n.Registration)); !errors.Is(err, ErrSteamBusy) {
		t.Fatalf("原回执已被另一写入结单时不得重复登记：%v", err)
	}
	if _, err := db.InstanceTemplate(ctx, node.ID, "busy"); err != nil {
		t.Fatal(err)
	}

	// 两处写入必须同一事务：模板编号已被占用时原回执不得变为成功。
	occupied := insert("dup-op")
	if err := db.FinishTemplateDeployment(ctx, accept(occupied), template("busy", n.Registration)); err == nil {
		t.Fatal("模板编号已占用时必须失败")
	}
	if got, err := db.SteamOperation(ctx, "dup-op"); err != nil || got.Status != "savingInstance" {
		t.Fatalf("模板登记失败时回执不得变为成功：%+v %v", got, err)
	}
	if got, err := db.SteamOperation(ctx, "busy"); err != nil || got.Status != "succeeded" {
		t.Fatalf("已登记的原模板不得被覆盖：%+v %v", got, err)
	}
}
