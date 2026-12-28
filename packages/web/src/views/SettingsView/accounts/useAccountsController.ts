import { useCallback, useEffect, useState } from 'react';
import {
  ACCOUNT_QUOTA_CAPABILITIES,
  type AccountProfileAgent,
  type DiscoveredAccountCandidate,
  type LocalAccountsSnapshot,
} from '@seorak/types';
import {
  connectAccountProfile,
  connectAccountProfilesBatch,
  connectAllDiscoveredAccountsApi,
  disconnectAccountProfile,
  discoverLocalAccountsApi,
  fetchLocalAccounts,
  refreshAccountQuotasApi,
  updateAccountProfileApi,
} from '../../../lib/accountsApi.js';
import { count } from '../../../lib/voice/index.js';
import type { AccountFeedback } from './accountsConstants.js';

export function useAccountsController(initialSnapshot?: LocalAccountsSnapshot) {
  const [snapshot, setSnapshot] = useState<LocalAccountsSnapshot | null>(
    initialSnapshot ?? null,
  );
  const [loading, setLoading] = useState(!initialSnapshot);
  const [discovering, setDiscovering] = useState(false);
  const [candidates, setCandidates] = useState<DiscoveredAccountCandidate[] | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<AccountFeedback | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [stripHooksOnRemove, setStripHooksOnRemove] = useState(false);
  const [enablePollingOnConnect, setEnablePollingOnConnect] = useState(false);

  useEffect(() => {
    if (initialSnapshot) {
      setSnapshot(initialSnapshot);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    fetchLocalAccounts(controller.signal)
      .then((res) => {
        if (res.status === 'ready') {
          setSnapshot(res.data);
        } else if (res.status === 'error') {
          setFeedback({ text: res.message, isError: true });
        }
      })
      .finally(() => setLoading(false));
    discoverLocalAccountsApi()
      .then((res) => {
        if (controller.signal.aborted) return;
        if (res.ok) {
          setCandidates(res.data.candidates);
        } else {
          setFeedback((prev) => prev ?? { text: `Profile scan unavailable: ${res.error}`, isError: true });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setFeedback((prev) => prev ?? { text: 'Could not scan local profile folders.', isError: true });
        }
      });
    return () => controller.abort();
  }, [initialSnapshot]);

  const copyCommand = useCallback((id: string, command: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(command).catch(() => {});
    }
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((cur) => (cur === id ? null : cur));
    }, 1800);
  }, []);

  const handleDiscover = useCallback(async () => {
    setDiscovering(true);
    setFeedback(null);
    try {
      const res = await discoverLocalAccountsApi();
      if (res.ok) {
        setCandidates(res.data.candidates);
        const unconnected = res.data.candidates.filter((c) => !c.alreadyConnected).length;
        setFeedback({
          text:
            res.data.candidates.length === 0
              ? 'No local profile directories found.'
              : `Found ${count(res.data.candidates.length, 'local profile')} (${unconnected} new).`,
          isError: false,
        });
      } else {
        setFeedback({ text: res.error, isError: true });
      }
    } finally {
      setDiscovering(false);
    }
  }, []);

  const handleConnectCandidate = useCallback(
    async (candidate: DiscoveredAccountCandidate) => {
      setBusyKey(`connect:${candidate.accountRef}`);
      setFeedback(null);
      try {
        const res = await connectAccountProfile({
          agent: candidate.agent,
          configDir: candidate.configDir,
          label: candidate.suggestedLabel,
          quotaPollingEnabled:
            ACCOUNT_QUOTA_CAPABILITIES[candidate.agent].supportsOptInQuotaPolling &&
            enablePollingOnConnect,
          installHooks: true,
        });
        if (res.ok) {
          setSnapshot(res.data.snapshot);
          setCandidates((prev) =>
            prev
              ? prev.map((c) =>
                  c.accountRef === candidate.accountRef
                    ? { ...c, alreadyConnected: true, hookStatus: 'bound' }
                    : c,
                )
              : prev,
          );
          setFeedback({
            text: `Connected "${candidate.suggestedLabel}" and bound hooks.`,
            isError: false,
          });
        } else {
          setFeedback({ text: res.error, isError: true });
        }
      } finally {
        setBusyKey(null);
      }
    },
    [enablePollingOnConnect],
  );

  const handleConnectAll = useCallback(async () => {
    setBusyKey('connect-all');
    setFeedback(null);
    try {
      if (candidates === null) {
        const res = await connectAllDiscoveredAccountsApi({
          quotaPollingEnabled: enablePollingOnConnect,
          repairHooks: true,
        });
        if (res.ok) {
          setSnapshot(res.data.snapshot);
          setCandidates(
            res.data.discovered.candidates.map((c) => ({ ...c, alreadyConnected: true })),
          );
          const repairedNote =
            res.data.repaired.length > 0
              ? ` and repaired hooks on ${res.data.repaired.length}`
              : '';
          const errSuffix =
            res.data.errors.length > 0 ? ` (${res.data.errors.length} failed)` : '';
          setFeedback({
            text:
              res.data.connected.length > 0 || res.data.repaired.length > 0
                ? `Connected ${count(res.data.connected.length, 'profile')}${repairedNote}${errSuffix}.`
                : 'All discovered local profiles are already connected.',
            isError: res.data.errors.length > 0 && res.data.connected.length === 0,
          });
        } else {
          setFeedback({ text: res.error, isError: true });
        }
        return;
      }

      const pending = candidates.filter((c) => !c.alreadyConnected);
      if (pending.length === 0) return;
      const res = await connectAccountProfilesBatch(
        pending.map((c) => ({
          agent: c.agent,
          configDir: c.configDir,
          label: c.suggestedLabel,
          quotaPollingEnabled:
            ACCOUNT_QUOTA_CAPABILITIES[c.agent].supportsOptInQuotaPolling &&
            enablePollingOnConnect,
          installHooks: true,
        })),
      );
      if (res.ok) {
        setSnapshot(res.data.snapshot);
        setCandidates((prev) =>
          prev ? prev.map((c) => ({ ...c, alreadyConnected: true })) : prev,
        );
        const errSuffix =
          res.data.errors.length > 0 ? ` (${res.data.errors.length} failed)` : '';
        setFeedback({
          text: `Connected ${count(res.data.connected.length, 'profile')} and installed hooks${errSuffix}.`,
          isError: res.data.errors.length > 0 && res.data.connected.length === 0,
        });
      } else {
        setFeedback({ text: res.error, isError: true });
      }
    } finally {
      setBusyKey(null);
    }
  }, [candidates, enablePollingOnConnect]);

  const handleManualAdd = useCallback(
    async (input: {
      agent: AccountProfileAgent;
      configDir: string;
      label: string;
      enablePolling: boolean;
    }): Promise<boolean> => {
      if (!input.configDir.trim()) {
        setFeedback({ text: 'Enter a profile directory path.', isError: true });
        return false;
      }
      setBusyKey('manual-add');
      setFeedback(null);
      try {
        const res = await connectAccountProfile({
          agent: input.agent,
          configDir: input.configDir.trim(),
          ...(input.label.trim() ? { label: input.label.trim() } : {}),
          quotaPollingEnabled:
            ACCOUNT_QUOTA_CAPABILITIES[input.agent].supportsOptInQuotaPolling &&
            input.enablePolling,
          installHooks: true,
        });
        if (res.ok) {
          setSnapshot(res.data.snapshot);
          setFeedback({
            text: 'Profile connected and Seorak hooks installed.',
            isError: false,
          });
          return true;
        }
        setFeedback({ text: res.error, isError: true });
        return false;
      } finally {
        setBusyKey(null);
      }
    },
    [],
  );

  const handleSaveRename = useCallback(
    async (accountRef: string, rawLabel: string): Promise<boolean> => {
      const trimmed = rawLabel.trim();
      if (!trimmed) {
        setFeedback({ text: 'Account label cannot be empty.', isError: true });
        return false;
      }
      setBusyKey(`rename:${accountRef}`);
      setFeedback(null);
      try {
        const res = await updateAccountProfileApi(accountRef, { label: trimmed });
        if (res.ok) {
          setSnapshot(res.data.snapshot);
          setFeedback({ text: `Renamed account to "${trimmed}".`, isError: false });
          return true;
        }
        setFeedback({ text: res.error, isError: true });
        return false;
      } finally {
        setBusyKey(null);
      }
    },
    [],
  );

  const handleSaveMonthlyCost = useCallback(
    async (accountRef: string, rawCost: string): Promise<boolean> => {
      const trimmed = rawCost.trim();
      let monthlyCostUsd: number | null = null;
      if (trimmed.length > 0) {
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 10_000) {
          setFeedback({
            text: 'Enter a monthly plan cost between 0 and 10000, or leave blank to clear.',
            isError: true,
          });
          return false;
        }
        monthlyCostUsd = Math.round(parsed * 100) / 100;
      }
      setBusyKey(`cost:${accountRef}`);
      setFeedback(null);
      try {
        const res = await updateAccountProfileApi(accountRef, { monthlyCostUsd });
        if (res.ok) {
          setSnapshot(res.data.snapshot);
          setFeedback({
            text:
              monthlyCostUsd !== null
                ? `Saved local plan cost ($${monthlyCostUsd}/mo).`
                : 'Cleared local plan cost.',
            isError: false,
          });
          return true;
        }
        setFeedback({ text: res.error, isError: true });
        return false;
      } finally {
        setBusyKey(null);
      }
    },
    [],
  );

  const handleTogglePolling = useCallback(
    async (accountRef: string, nextEnabled: boolean) => {
      setBusyKey(`poll:${accountRef}`);
      setFeedback(null);
      try {
        const res = await updateAccountProfileApi(accountRef, {
          quotaPollingEnabled: nextEnabled,
        });
        if (res.ok) {
          setSnapshot(res.data.snapshot);
          setFeedback({
            text: nextEnabled
              ? 'Opt-in cached quota polling enabled (5m active, 15m idle).'
              : 'Quota polling turned off for this profile.',
            isError: false,
          });
        } else {
          setFeedback({ text: res.error, isError: true });
        }
      } finally {
        setBusyKey(null);
      }
    },
    [],
  );

  const handleRepairHooks = useCallback(async (accountRef: string) => {
    setBusyKey(`repair:${accountRef}`);
    setFeedback(null);
    try {
      const res = await updateAccountProfileApi(accountRef, { repairHooks: true });
      if (res.ok) {
        setSnapshot(res.data.snapshot);
        setFeedback({ text: 'Repaired Seorak hooks for this profile.', isError: false });
      } else {
        setFeedback({ text: res.error, isError: true });
      }
    } finally {
      setBusyKey(null);
    }
  }, []);

  const handleDisconnect = useCallback(
    async (accountRef: string, label: string) => {
      setBusyKey(`remove:${accountRef}`);
      setFeedback(null);
      try {
        const res = await disconnectAccountProfile(accountRef, stripHooksOnRemove);
        if (res.ok) {
          setSnapshot(res.data.snapshot);
          setCandidates((prev) =>
            prev
              ? prev.map((c) =>
                  c.accountRef === accountRef ? { ...c, alreadyConnected: false } : c,
                )
              : prev,
          );
          setFeedback({
            text: `Disconnected "${label}"${stripHooksOnRemove ? ' and removed hooks' : ''}.`,
            isError: false,
          });
        } else {
          setFeedback({ text: res.error, isError: true });
        }
      } finally {
        setBusyKey(null);
      }
    },
    [stripHooksOnRemove],
  );

  const handleRefreshOne = useCallback(async (accountRef: string, label: string) => {
    setBusyKey(`refresh:${accountRef}`);
    setFeedback(null);
    try {
      const res = await refreshAccountQuotasApi(accountRef);
      if (res.ok) {
        setSnapshot(res.data.snapshot);
        const updated = res.data.snapshot.accounts.find((a) => a.accountRef === accountRef);
        const diag = updated?.quotaPollDiagnostic;
        setFeedback({
          text: diag ? `Checked ${label}: ${diag}` : `Refreshed quota for ${label}.`,
          isError:
            updated?.quotaPollStatus === 'error' ||
            updated?.quotaPollStatus === 'reauth-required',
        });
      } else {
        setFeedback({ text: res.error, isError: true });
      }
    } finally {
      setBusyKey(null);
    }
  }, []);

  const handleRefreshAll = useCallback(async () => {
    setBusyKey('refresh-all');
    setFeedback(null);
    try {
      const res = await refreshAccountQuotasApi();
      if (res.ok) {
        setSnapshot(res.data.snapshot);
        setFeedback({ text: 'Refreshed opted-in account quotas.', isError: false });
      } else {
        setFeedback({ text: res.error, isError: true });
      }
    } finally {
      setBusyKey(null);
    }
  }, []);

  return {
    accounts: snapshot?.accounts ?? [],
    loading,
    discovering,
    candidates,
    busyKey,
    feedback,
    setFeedback,
    copiedId,
    stripHooksOnRemove,
    setStripHooksOnRemove,
    enablePollingOnConnect,
    setEnablePollingOnConnect,
    copyCommand,
    handleDiscover,
    handleConnectCandidate,
    handleConnectAll,
    handleManualAdd,
    handleSaveRename,
    handleSaveMonthlyCost,
    handleTogglePolling,
    handleRepairHooks,
    handleDisconnect,
    handleRefreshOne,
    handleRefreshAll,
  };
}
