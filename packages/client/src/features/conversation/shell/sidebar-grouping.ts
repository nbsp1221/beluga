import type { ConversationActivity } from '@workspace/protocol/host';
import { type Session, sessionTitle } from '../contract.js';

export function sameSidebarSessions(prev: readonly Session[], next: readonly Session[]) {
  if (prev === next) {
    return true;
  }
  if (prev.length !== next.length) {
    return false;
  }
  for (let i = 0; i < prev.length; i += 1) {
    const left = prev[i];
    const right = next[i];
    if (
      left.id !== right.id ||
      left.title !== right.title ||
      left.workspaceId !== right.workspaceId ||
      left.isDraft !== right.isDraft ||
      (left.isDraft && Boolean(left.draft.trim()) !== Boolean(right.draft.trim())) ||
      left.createdOrder !== right.createdOrder ||
      left.pinnedAt !== right.pinnedAt ||
      left.archivedAt !== right.archivedAt ||
      left.activeSubmissionId !== right.activeSubmissionId ||
      left.completedSubmissionId !== right.completedSubmissionId ||
      left.compacting !== right.compacting ||
      left.branching !== right.branching
    ) {
      return false;
    }
  }
  return true;
}

export function resolveFallbackSession(sessions: readonly Session[], initialId: string) {
  return (
    sessions.find((session) => session.id === initialId && !session.archivedAt) ??
    sessions.find((session) => !session.archivedAt && session.isDraft) ??
    sessions.find((session) => !session.archivedAt)
  );
}

export function groupActiveSessions(
  sessions: readonly Session[],
  searchTerm: string,
  sortByName: boolean,
) {
  const matches = sessions.filter(
    (session) =>
      !session.isDraft &&
      !session.archivedAt &&
      sessionTitle(session).toLowerCase().includes(searchTerm),
  );
  matches.sort((left, right) => {
    const leftPinned = left.pinnedAt ?? '';
    const rightPinned = right.pinnedAt ?? '';
    if (leftPinned !== rightPinned) {
      if (!leftPinned) {
        return 1;
      }
      if (!rightPinned) {
        return -1;
      }
      return rightPinned.localeCompare(leftPinned);
    }
    if (sortByName) {
      return sessionTitle(left).localeCompare(sessionTitle(right));
    }
    return (right.createdOrder ?? 0) - (left.createdOrder ?? 0);
  });
  const groups = new Map<Session['workspaceId'], Session[]>();
  for (const session of matches) {
    const group = groups.get(session.workspaceId);
    if (group) {
      group.push(session);
    } else {
      groups.set(session.workspaceId, [session]);
    }
  }
  return groups;
}

export function filterArchivedSessions(sessions: readonly Session[], searchTerm: string) {
  return sessions
    .filter(
      (session) =>
        !session.isDraft &&
        Boolean(session.archivedAt) &&
        sessionTitle(session).toLowerCase().includes(searchTerm),
    )
    .sort((left, right) => (right.archivedAt ?? '').localeCompare(left.archivedAt ?? ''));
}

export function getSessionActivity(
  session: Session,
  activity: ConversationActivity | undefined,
  currentId: string,
) {
  const status = activity?.[session.id];
  return {
    running: Boolean(
      status?.running ||
      session.compacting ||
      (session.id === currentId && session.activeSubmissionId),
    ),
    unread: Boolean(status?.unreadCompletion),
  };
}
