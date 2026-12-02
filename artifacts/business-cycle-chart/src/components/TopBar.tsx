import { useEffect, useRef, useState, type ReactElement } from "react";
import { AlertTriangle, Check, Loader2, Menu, RefreshCw, UserRound, X } from "lucide-react";
import { Link, useLocation } from "wouter";
import type { SaveStatus } from "@/hooks/use-persisted-settings";
import { useAuth } from "@/lib/auth";

interface TopBarProps {
  lastUpdated: number | null;
  isRefreshing: boolean;
  onRefresh: () => void;
  saveStatus?: SaveStatus;
}

interface IndicatorContent {
  icon: ReactElement;
  label: string;
  color: string;
}

function contentFor(status: Exclude<SaveStatus, "idle">): IndicatorContent {
  if (status === "saving") {
    return {
      icon: <Loader2 size={11} className="animate-spin" aria-hidden="true" />,
      label: "Saving…",
      color: "hsl(220 10% 55%)",
    };
  }
  if (status === "error") {
    return {
      icon: <AlertTriangle size={11} aria-hidden="true" />,
      label: "Save failed",
      color: "hsl(0 70% 60%)",
    };
  }
  return {
    icon: <Check size={11} aria-hidden="true" />,
    label: "Saved",
    color: "hsl(142 60% 55%)",
  };
}

/**
 * Renders the save indicator with a fixed-width slot at sm+ to avoid layout
 * shift on the adjacent "Updated …" text + Refresh button. When status is
 * "idle", we keep the *last* non-idle content mounted but invisible so the
 * fade-out is smooth and the slot width stays reserved.
 */
export function SaveIndicator({ status }: { status: SaveStatus }) {
  if (status === "idle") return null;
  const content = contentFor(status);
  return (
    <span
      className="inline-flex items-center gap-1 text-xs"
      style={{
        color: content.color,
        fontFamily: "'Inter', sans-serif",
        letterSpacing: "-0.005em",
        pointerEvents: "none",
      }}
      data-testid="save-indicator"
      data-status={status}
      aria-live="polite"
    >
      {content.icon}
      <span className="hidden sm:inline">{content.label}</span>
    </span>
  );
}

const TABS: { path: string; label: string; short: string }[] = [
  { path: "/", label: "Business Cycle Chart", short: "Cycle" },
  { path: "/fractal", label: "Fractal Overlay", short: "Fractal" },
  { path: "/channel", label: "Channel", short: "Channel" },
  { path: "/housing", label: "Housing", short: "Housing" },
  { path: "/recession", label: "Recession", short: "Recess." },
  { path: "/rate-shock", label: "Rate Shock", short: "Rates" },
  { path: "/cyclical", label: "Cyclical GDP", short: "GDP" },
  { path: "/gli", label: "Global Liquidity", short: "GLI" },
  { path: "/china-gold", label: "China × Gold", short: "CN×Au" },
  { path: "/btc-quantile", label: "BTC Quantile", short: "BTC Q" },
];

function formatTimestamp(unix: number): string {
  const d = new Date(unix * 1000);
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function Tabs() {
  const [location] = useLocation();
  return (
    <div
      className="hidden sm:flex items-center gap-1 overflow-x-auto flex-1 min-w-0 -mx-1 px-1 scrollbar-none"
      style={{ scrollbarWidth: "none" }}
    >
      <div
        className="w-2 h-2 rounded-full mr-1.5 sm:mr-2.5 shrink-0"
        style={{ background: "hsl(224 100% 58%)" }}
      />
      {TABS.map((tab) => {
        const active = location === tab.path;
        return (
          <Link
            key={tab.path}
            href={tab.path}
            className="px-2 sm:px-2.5 py-1 rounded text-sm font-semibold tracking-tight transition-colors shrink-0"
            style={{
              color: active ? "hsl(220 14% 95%)" : "hsl(220 10% 45%)",
              background: active ? "hsl(230 12% 14%)" : "transparent",
              fontFamily: "'Inter', sans-serif",
              letterSpacing: "-0.01em",
            }}
            data-testid={`tab-${tab.path === "/" ? "home" : tab.path.slice(1)}`}
          >
            <span className="hidden sm:inline">{tab.label}</span>
            <span className="sm:hidden">{tab.short}</span>
          </Link>
        );
      })}
    </div>
  );
}

/** Mobile-only refresh feedback (the desktop button/timestamp are hidden on phones). */
function MobileRefreshStatus({ isRefreshing }: { isRefreshing: boolean }) {
  const [justDone, setJustDone] = useState(false);
  const wasRefreshing = useRef(false);
  useEffect(() => {
    if (wasRefreshing.current && !isRefreshing) {
      setJustDone(true);
      const t = setTimeout(() => setJustDone(false), 3000);
      wasRefreshing.current = false;
      return () => clearTimeout(t);
    }
    wasRefreshing.current = isRefreshing;
    return undefined;
  }, [isRefreshing]);
  if (!isRefreshing && !justDone) return null;
  return (
    <span className="sm:hidden flex items-center gap-1 text-xs shrink-0" role="status"
      style={{ color: isRefreshing ? "hsl(224 100% 72%)" : "hsl(150 60% 55%)", fontFamily: "'Inter', sans-serif" }}
      data-testid="mobile-refresh-status">
      {isRefreshing ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
      {isRefreshing ? "Refreshing…" : "Updated"}
    </span>
  );
}

/** Mobile: hamburger -> full-screen menu with tabs, account links, refresh. */
function MobileMenu({ onRefresh, isRefreshing, lastUpdated }: { onRefresh: () => void; isRefreshing: boolean; lastUpdated?: TopBarProps["lastUpdated"] }) {
  const [open, setOpen] = useState(false);
  const [location] = useLocation();
  const { user, logout } = useAuth();
  useEffect(() => {
    document.body.style.overflow = open ? "hidden" : "";
    return () => { document.body.style.overflow = ""; };
  }, [open]);
  const active = TABS.find((t) => t.path === location);
  return (
    <div className="flex sm:hidden items-center gap-2 flex-1 min-w-0">
      <button onClick={() => setOpen(true)} aria-label="Open menu"
        className="flex items-center justify-center w-8 h-8 rounded shrink-0"
        style={{ background: "hsl(230 12% 14%)", color: "hsl(220 14% 85%)", border: "1px solid hsl(230 10% 18%)" }}
        data-testid="button-menu">
        <Menu size={16} />
      </button>
      <span className="text-sm font-semibold truncate" style={{ color: "hsl(220 14% 95%)", fontFamily: "'Inter', sans-serif", letterSpacing: "-0.01em" }}>
        {active?.label ?? "Ahead of the Turn"}
      </span>
      {open && (
        <div className="fixed inset-0 z-50 flex flex-col" style={{ background: "hsl(230 14% 8%)", paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }} role="dialog" aria-modal="true">
          <div className="flex items-center justify-between h-11 px-3 border-b shrink-0" style={{ borderColor: "hsl(230 10% 14%)" }}>
            <div className="flex items-center gap-2">
              <div className="w-2 h-2 rounded-full" style={{ background: "hsl(224 100% 58%)" }} />
              <span className="text-xs tracking-wide" style={{ color: "hsl(220 10% 45%)", fontFamily: "'JetBrains Mono', monospace" }}>AHEAD OF THE TURN</span>
            </div>
            <button onClick={() => setOpen(false)} aria-label="Close menu" className="w-8 h-8 flex items-center justify-center rounded" style={{ color: "hsl(220 14% 85%)" }}>
              <X size={18} />
            </button>
          </div>
          <nav className="flex-1 overflow-y-auto px-4 py-4">
            {TABS.map((tab) => {
              const isActive = location === tab.path;
              return (
                <Link key={tab.path} href={tab.path} onClick={() => setOpen(false)}
                  className="block py-3 text-xl font-semibold tracking-tight border-b"
                  style={{ color: isActive ? "hsl(224 100% 72%)" : "hsl(220 14% 90%)", borderColor: "hsl(230 10% 12%)", fontFamily: "'Inter', sans-serif", letterSpacing: "-0.02em" }}
                  data-testid={`menu-${tab.path === "/" ? "home" : tab.path.slice(1)}`}>
                  {tab.label}
                </Link>
              );
            })}
            <button onClick={() => { setOpen(false); onRefresh(); }} disabled={isRefreshing}
              className="flex items-center gap-2 py-3 mt-2 text-base disabled:opacity-50" style={{ color: "hsl(220 14% 65%)", fontFamily: "'Inter', sans-serif" }}>
              <RefreshCw size={14} className={isRefreshing ? "animate-spin" : ""} /> {isRefreshing ? "Refreshing…" : "Refresh data"}
            </button>
            <div className="text-xs" style={{ color: "hsl(220 10% 45%)", fontFamily: "'JetBrains Mono', monospace" }}>
              {lastUpdated ? `Updated ${formatTimestamp(lastUpdated)}` : "No data yet"}
            </div>
          </nav>
          {user && (
            <div className="px-4 py-4 border-t shrink-0" style={{ borderColor: "hsl(230 10% 14%)" }}>
              <div className="text-xs mb-2 truncate" style={{ color: "hsl(220 10% 45%)", fontFamily: "'JetBrains Mono', monospace" }}>{user.email}</div>
              <div className="flex gap-4 text-sm" style={{ fontFamily: "'Inter', sans-serif" }}>
                <Link href="/account" onClick={() => setOpen(false)} style={{ color: "hsl(220 14% 85%)" }}>Account</Link>
                {user.role === "admin" && <Link href="/admin" onClick={() => setOpen(false)} style={{ color: "hsl(220 14% 85%)" }}>Admin</Link>}
                <button onClick={() => { setOpen(false); void logout(); }} style={{ color: "hsl(220 10% 55%)" }}>Sign out</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function AccountMenu() {
  const { user, logout } = useAuth();
  const [open, setOpen] = useState(false);
  if (!user) return null;
  const item = "block w-full text-left px-3 py-1.5 text-xs rounded";
  return (
    <div className="relative shrink-0">
      <button onClick={() => setOpen((o) => !o)} aria-label="Account" title={user.email}
        className="flex items-center justify-center w-7 h-7 rounded"
        style={{ background: "hsl(230 12% 14%)", color: "hsl(220 14% 65%)", border: "1px solid hsl(230 10% 18%)" }}
        data-testid="button-account">
        <UserRound size={13} />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute right-0 mt-1 z-50 w-48 rounded border p-1" style={{ background: "hsl(230 12% 11%)", borderColor: "hsl(230 10% 18%)" }}>
            <div className="px-3 py-1.5 text-xs truncate" style={{ color: "hsl(220 10% 45%)" }}>{user.email}</div>
            <Link href="/account" className={item} style={{ color: "hsl(220 14% 85%)" }} onClick={() => setOpen(false)}>Account</Link>
            {user.role === "admin" && <Link href="/admin" className={item} style={{ color: "hsl(220 14% 85%)" }} onClick={() => setOpen(false)}>Admin</Link>}
            <button className={item} style={{ color: "hsl(220 14% 85%)" }} onClick={() => { setOpen(false); void logout(); }}>Sign out</button>
          </div>
        </>
      )}
    </div>
  );
}

export default function TopBar({ lastUpdated, isRefreshing, onRefresh, saveStatus = "idle" }: TopBarProps) {
  return (
    <header
      className="flex items-center justify-between gap-2 h-11 shrink-0 border-b"
      style={{
        background: "hsl(230 14% 8%)",
        borderColor: "hsl(230 10% 14%)",
        paddingLeft: "max(0.5rem, env(safe-area-inset-left))",
        paddingRight: "max(0.5rem, env(safe-area-inset-right))",
      }}
      data-testid="topbar"
    >
      {/* Left — hamburger + current tab on mobile, tab strip on sm+ */}
      <MobileMenu onRefresh={onRefresh} isRefreshing={isRefreshing} lastUpdated={lastUpdated} />
      <Tabs />

      {/* Right — save indicator + last updated + refresh, grouped so they
          never collide with the tabs as they grow on wider routes. */}
      <div className="flex items-center gap-2 sm:gap-3 shrink-0">
        <MobileRefreshStatus isRefreshing={isRefreshing} />
        <SaveIndicator status={saveStatus} />
        <div className="hidden sm:flex items-center gap-2 sm:gap-3">
        {lastUpdated ? (
          <span
            className="text-xs hidden md:inline"
            style={{
              color: "hsl(220 10% 45%)",
              fontFamily: "'JetBrains Mono', monospace",
              letterSpacing: "0.01em",
            }}
            data-testid="last-updated"
          >
            Updated {formatTimestamp(lastUpdated)}
          </span>
        ) : (
          <span
            className="text-xs hidden md:inline"
            style={{ color: "hsl(220 10% 30%)", fontFamily: "'JetBrains Mono', monospace" }}
          >
            No data yet
          </span>
        )}
        <button
        onClick={onRefresh}
        disabled={isRefreshing}
        aria-label="Refresh"
        className="flex items-center gap-1.5 px-2 sm:px-3 py-1.5 rounded text-xs font-medium transition-all duration-150 disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
        style={{
          background: isRefreshing ? "hsl(224 100% 58% / 0.15)" : "hsl(230 12% 14%)",
          color: isRefreshing ? "hsl(224 100% 72%)" : "hsl(220 14% 65%)",
          border: "1px solid hsl(230 10% 18%)",
          fontFamily: "'Inter', sans-serif",
        }}
        onMouseEnter={(e) => {
          if (!isRefreshing) {
            (e.target as HTMLElement).closest("button")!.style.background = "hsl(224 100% 58% / 0.12)";
            (e.target as HTMLElement).closest("button")!.style.color = "hsl(224 100% 72%)";
            (e.target as HTMLElement).closest("button")!.style.borderColor = "hsl(224 100% 58% / 0.3)";
          }
        }}
        onMouseLeave={(e) => {
          if (!isRefreshing) {
            (e.target as HTMLElement).closest("button")!.style.background = "hsl(230 12% 14%)";
            (e.target as HTMLElement).closest("button")!.style.color = "hsl(220 14% 65%)";
            (e.target as HTMLElement).closest("button")!.style.borderColor = "hsl(230 10% 18%)";
          }
        }}
        data-testid="button-refresh"
      >
        <RefreshCw
          size={11}
          className={isRefreshing ? "animate-spin" : ""}
        />
        <span className="hidden sm:inline">Refresh</span>
      </button>
        <AccountMenu />
        </div>
      </div>
    </header>
  );
}
