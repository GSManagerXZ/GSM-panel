package instances

import (
	"context"
	"fmt"

	"github.com/GSManagerXZ/GSM-panel/internal/store"
)

func (s *Service) scheduledOwner(ctx context.Context, plan store.InstanceSchedule, record Record) (store.User, error) {
	user, err := s.db.InstanceUser(ctx, plan.OwnerID)
	if err != nil || user.Role != plan.OwnerRole {
		return store.User{}, ErrForbidden
	}
	if record.ID != plan.InstanceID || record.NodeID != plan.NodeID || record.RemoteID == "" || record.Deleting || expiredAt(record, s.now()) {
		return store.User{}, ErrForbidden
	}
	if user.Role != "admin" && (user.Role != "user" || !containsMember(record.MemberIDs, user.ID)) {
		return store.User{}, ErrForbidden
	}
	return user, nil
}

func (s *Service) scheduleActor(ctx context.Context, plan store.InstanceSchedule, record Record) (Actor, error) {
	user, err := s.scheduledOwner(ctx, plan, record)
	if err != nil {
		return Actor{}, err
	}
	return Actor{User: user, Scheduled: true, Recheck: func() error {
		fresh, err := s.load(ctx, plan.InstanceID)
		if err != nil {
			return err
		}
		_, err = s.scheduledOwner(ctx, plan, fresh)
		return err
	}}, nil
}

func (s *Service) scheduledOperationAllowed(ctx context.Context, op operationRecord, record Record) error {
	if op.ScheduleRunID == "" || op.ActorID <= 0 {
		return ErrForbidden
	}
	run, err := s.db.InstanceScheduleRun(ctx, op.ScheduleRunID)
	if err != nil {
		return fmt.Errorf("%w：计划运行记录不存在", ErrForbidden)
	}
	if run.OperationID != op.ID || run.InstanceID != op.InstanceID || run.NodeID != op.NodeID {
		return ErrForbidden
	}
	plan, err := s.db.InstanceSchedule(ctx, op.InstanceID, run.ScheduleID)
	if err != nil {
		return err
	}
	if plan.Version != run.ScheduleVersion || plan.OwnerID != op.ActorID || plan.OwnerRole != op.ActorRole || plan.Status != "active" && plan.Status != "completed" {
		return ErrForbidden
	}
	user, err := s.scheduledOwner(ctx, plan, record)
	if err != nil || user.Role != op.ActorRole {
		return ErrForbidden
	}
	return nil
}
