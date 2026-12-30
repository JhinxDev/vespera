import {
  BarChart3,
  Calendar,
  Key,
  Layers,
  LayoutGrid,
  Link2,
  MessageSquare,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

export type NavView = "overview" | "calendar" | "queue" | "analytics" | "comments" | "channels" | "automations" | "api";

export interface NavItem {
  id: NavView;
  path: string;
  label: string;
  section: "MAIN MENU" | "CHANNELS" | "SYSTEM";
  icon: LucideIcon;
}

export const NAV_ITEMS: NavItem[] = [
  { id: "overview", path: "/", label: "Overview", section: "MAIN MENU", icon: LayoutGrid },
  { id: "calendar", path: "/calendar", label: "Calendar", section: "MAIN MENU", icon: Calendar },
  { id: "queue", path: "/queue", label: "Queue", section: "MAIN MENU", icon: Layers },
  { id: "analytics", path: "/analytics", label: "Analytics", section: "MAIN MENU", icon: BarChart3 },
  { id: "comments", path: "/comments", label: "Comments", section: "MAIN MENU", icon: MessageSquare },
  { id: "channels", path: "/channels", label: "Channels & Connect", section: "CHANNELS", icon: Link2 },
  { id: "automations", path: "/automations", label: "Automations", section: "SYSTEM", icon: Workflow },
  { id: "api", path: "/api-mcp", label: "API & MCP", section: "SYSTEM", icon: Key },
];

/** What the address says: the page, the workspace and the post that is open over it. */
export interface Route {
  view: NavView;
  workspace: string;
  postId: string | null;
}

export function parseRoute(): Route {
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  const params = new URLSearchParams(window.location.search);
  return {
    view: path === "/overview" ? "overview" : NAV_ITEMS.find(item => item.path === path)?.id ?? "overview",
    workspace: params.get("workspace") || "all",
    postId: params.get("post"),
  };
}

function routeUrl({ view, workspace, postId }: Route): string {
  const params = new URLSearchParams();
  if (workspace !== "all") params.set("workspace", workspace);
  if (postId) params.set("post", postId);
  const search = params.toString();
  const path = NAV_ITEMS.find(item => item.id === view)?.path ?? "/";
  return search ? `${path}?${search}` : path;
}

/** Marks a history entry that this app added for an open post, so closing it can go back. */
const POST_ENTRY = { vspPost: true };

/**
 * The route, kept in the address bar. Every change reads the latest route, so two changes in a row
 * (workspace, then page) cannot undo each other.
 */
export function useRoute(options: {
  /** Called before Back takes the open post away. Returns true when it asks first, so the post stays. */
  holdsBack: () => boolean;
  /** Called after Back or Forward moved to another page. */
  onTravel: () => void;
}) {
  const [route, setRoute] = useState(parseRoute);
  const routeRef = useRef(route);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const closing = useRef(false);
  const opening = useRef<string | null>(null);

  const show = useCallback((next: Route) => {
    routeRef.current = next;
    setRoute(next);
  }, []);

  const navigate = useCallback(
    (view: NavView, workspace = routeRef.current.workspace) => {
      const next = { view, workspace, postId: null };
      show(next);
      if (routeUrl(next) !== `${window.location.pathname}${window.location.search}`) {
        window.history.pushState(null, "", routeUrl(next));
      }
    },
    [show],
  );

  const selectWorkspace = useCallback(
    (workspace: string) => {
      const next = { ...routeRef.current, workspace };
      show(next);
      window.history.replaceState(window.history.state, "", routeUrl(next));
    },
    [show],
  );

  const openPost = useCallback(
    (postId: string) => {
      // Going back from the last post has not arrived yet; open this one after it.
      if (closing.current) {
        opening.current = postId;
        return;
      }
      const current = routeRef.current;
      if (current.postId === postId) return;
      const next = { ...current, postId };
      show(next);
      // Another platform of the same video takes the place of this one, so Back still closes.
      if (current.postId) window.history.replaceState(window.history.state, "", routeUrl(next));
      else window.history.pushState(POST_ENTRY, "", routeUrl(next));
    },
    [show],
  );

  const closePost = useCallback(() => {
    if (!routeRef.current.postId) return;
    const next = { ...routeRef.current, postId: null };
    show(next);
    if (window.history.state?.vspPost && !closing.current) {
      closing.current = true;
      window.history.back();
    } else {
      window.history.replaceState(null, "", routeUrl(next));
    }
  }, [show]);

  useEffect(() => {
    const onPopState = () => {
      closing.current = false;
      const current = routeRef.current;
      const next = parseRoute();
      if (current.postId && next.postId !== current.postId && optionsRef.current.holdsBack()) {
        window.history.pushState(POST_ENTRY, "", routeUrl(current));
        return;
      }
      const moved = next.view !== current.view;
      show(next);
      if (moved) optionsRef.current.onTravel();
      const waiting = opening.current;
      opening.current = null;
      if (waiting) openPost(waiting);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [show, openPost]);

  return { ...route, navigate, selectWorkspace, openPost, closePost };
}
