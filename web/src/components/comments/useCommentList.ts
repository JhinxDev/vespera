import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api";
import type { ChannelComment } from "../../types";
import { appendIds, commentsUrl, type InboxScope } from "./inbox";

const PAGE = 50;
const MOST_PER_REQUEST = 250;

interface Answer {
  comments: ChannelComment[];
  total: number;
}

async function fetchFrom(scope: InboxScope, start: number, count: number): Promise<Answer> {
  const comments: ChannelComment[] = [];
  let total = 0;
  while (comments.length < count) {
    const limit = Math.min(MOST_PER_REQUEST, count - comments.length);
    const answer = await api.getFresh<Answer>(commentsUrl(scope, limit, start + comments.length));
    total = answer.total;
    comments.push(...answer.comments);
    if (answer.comments.length < limit) break;
  }
  return { comments, total };
}

interface List {
  key: string;
  ids: string[];
  total: number;
  error: string | null;
}

const NOTHING: List = { key: "", ids: [], total: 0, error: null };

/**
 * The server's list for one scope. It is read again whenever `version` changes, keeping as many rows as
 * were loaded. Rows of another scope are never shown.
 */
export function useCommentList(scope: InboxScope, version: unknown, onSeen: (comments: ChannelComment[]) => void) {
  const key = `${scope.state} ${scope.channelId} ${scope.platform}`;
  const [list, setList] = useState<List>(NOTHING);
  const [loadingMore, setLoadingMore] = useState(false);
  const [retry, setRetry] = useState(0);
  const latest = useRef(0);
  const listRef = useRef(list);
  listRef.current = list;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const onSeenRef = useRef(onSeen);
  onSeenRef.current = onSeen;

  useEffect(() => {
    const request = ++latest.current;
    const shown = listRef.current;
    const count = shown.key === key ? Math.max(PAGE, shown.ids.length) : PAGE;
    void fetchFrom(scopeRef.current, 0, count).then(
      answer => {
        if (request !== latest.current) return;
        onSeenRef.current(answer.comments);
        setList({ key, ids: answer.comments.map(c => c.id), total: answer.total, error: null });
      },
      (error: unknown) => {
        if (request !== latest.current) return;
        const message = error instanceof Error ? error.message : String(error);
        setList(previous =>
          previous.key === key ? { ...previous, error: message } : { key, ids: [], total: 0, error: message },
        );
      },
    );
  }, [key, version, retry]);

  const reload = useCallback(() => setRetry(n => n + 1), []);

  async function loadMore() {
    const shown = listRef.current;
    const request = latest.current;
    setLoadingMore(true);
    try {
      const answer = await fetchFrom(scopeRef.current, shown.ids.length, PAGE);
      if (request !== latest.current) return;
      onSeenRef.current(answer.comments);
      setList({ ...shown, ids: appendIds(shown.ids, answer.comments), total: answer.total, error: null });
    } catch (error) {
      setList({ ...shown, error: error instanceof Error ? error.message : String(error) });
    } finally {
      setLoadingMore(false);
    }
  }

  const current = list.key === key;
  return {
    ids: current ? list.ids : [],
    total: current ? list.total : 0,
    error: current ? list.error : null,
    loading: !current,
    loadingMore,
    loadMore,
    reload,
  };
}
