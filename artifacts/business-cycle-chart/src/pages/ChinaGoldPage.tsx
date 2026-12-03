import { useCallback, useState } from "react";
import {
  useGetChinaGold,
  useRefreshChinaGold,
  getGetChinaGoldQueryKey,
} from "@workspace/api-client-react";
import type { ChinaGoldPayload } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import TopBar from "@/components/TopBar";
import { useToast } from "@/hooks/use-toast";
import {
  ChinaGoldLeadChart,
  ChinaGoldSignalBanner,
  ChinaGoldSignalChart,
  useChinaGoldSignal,
} from "@/components/ChinaGoldSignal";

// One answer up top (the banner). Two views of it:
//   • Signal view (default): gold price on green/red bands = what China says.
//   • Detailed view: the video's chart — China's lending vs gold, both as
//     smoothed 3-month changes, China moved 3 months ahead.
// The same button switches between them, in the same spot. The page always
// opens on the signal view.

export default function ChinaGoldPage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data, isLoading, isError } = useGetChinaGold();
  const refreshMutation = useRefreshChinaGold();
  const payload = data as ChinaGoldPayload | undefined;
  const signal = useChinaGoldSignal(payload);
  const [detail, setDetail] = useState(false);

  const handleRefresh = useCallback(() => {
    refreshMutation.mutate(undefined, {
      onSuccess: (fresh) => {
        queryClient.setQueryData(getGetChinaGoldQueryKey(), fresh);
        queryClient.invalidateQueries({ queryKey: getGetChinaGoldQueryKey() });
      },
      onError: (err) =>
        toast({
          title: "Refresh failed",
          description: err instanceof Error ? err.message : "Could not reach the data sources",
          variant: "destructive",
        }),
    });
  }, [refreshMutation, queryClient, toast]);

  const ready = payload && signal;

  return (
    <div className="flex flex-col w-full h-full overflow-hidden" style={{ background: "#0A0A0D" }}>
      <TopBar
        lastUpdated={payload?.lastUpdated ?? null}
        isRefreshing={refreshMutation.isPending}
        onRefresh={handleRefresh}
      />

      {ready && <ChinaGoldSignalBanner s={signal} detail={detail} onToggle={() => setDetail((d) => !d)} />}

      {ready ? (
        detail ? (
          <ChinaGoldLeadChart payload={payload} s={signal} />
        ) : (
          <ChinaGoldSignalChart payload={payload} s={signal} />
        )
      ) : (
        <div className="relative flex-1 min-h-0 flex flex-col items-center justify-center gap-2 text-center px-4">
          {isLoading ? (
            <span style={{ color: "hsl(220 10% 40%)", fontFamily: "'JetBrains Mono', monospace", fontSize: 12 }}>
              Loading…
            </span>
          ) : (
            <>
              <span style={{ color: "rgba(220,225,235,0.85)", fontFamily: "'Inter', sans-serif", fontSize: 14 }}>
                {isError ? "No China data in the database yet." : "No China data."}
              </span>
              <span style={{ color: "rgba(200,200,220,0.5)", fontFamily: "'JetBrains Mono', monospace", fontSize: 11 }}>
                Click Refresh to load it.
              </span>
            </>
          )}
        </div>
      )}

      {ready && (
        <div
          className="px-2 sm:px-4 py-1.5 flex-shrink-0"
          style={{
            borderTop: "1px solid hsl(230 10% 12%)",
            color: "rgba(200,200,220,0.38)",
            fontSize: "10px",
            fontFamily: "'JetBrains Mono', monospace",
            lineHeight: 1.5,
          }}
        >
          China line: the central bank's lending to banks (its balance sheet; the newest month from its monthly
          liquidity summary, out ~2 days after month end). Gold: COMEX futures.
        </div>
      )}
    </div>
  );
}
