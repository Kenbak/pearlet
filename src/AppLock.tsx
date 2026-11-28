import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert, AppState, Modal, Pressable, StyleSheet, Text, View } from 'react-native';

import { requireDeviceAuthentication } from './device-auth';
import {
  createLockConfig,
  matchPin,
  retryDelayMs,
  hashPin,
  type LockConfig,
  type LockMode,
  type LockNetwork,
} from './lock-core';
import { clearLockConfig, readLockConfig, saveLockConfig } from './lock-storage';
import { getRandomBytesAsync } from './native-entropy';
import { PearlLoader, PressScale, haptic } from './motion';
import { PearlBackdrop, PearlButtonFill, palette } from './PearlDesign';
import PinPad from './PinPad';
import { usePreferences } from './preferences';
import { shouldRelock } from './preferences-core';
import { eraseAllWallets } from './testnet-storage';

export type LockSession = {
  /** 'decoy' after the decoy PIN: only decoy wallets are shown. */
  mode: LockMode;
  pinEnabled: boolean;
  /** Whether a decoy PIN is set. Always false in decoy mode. */
  hasDecoy: boolean;
  decoyWallets: Record<LockNetwork, string[]>;
  /** Set or change the PIN for the current mode (the decoy PIN in decoy mode). */
  setPin: (pin: string) => Promise<void>;
  setDecoyPin: (pin: string | null) => Promise<void>;
  setDecoyWallet: (network: LockNetwork, id: string, decoy: boolean) => Promise<void>;
  checkPin: (pin: string) => Promise<boolean>;
  disablePin: () => Promise<void>;
};

const noop = async () => {};
const LockContext = createContext<LockSession>({
  mode: 'full',
  pinEnabled: false,
  hasDecoy: false,
  decoyWallets: { mainnet: [], testnet2: [] },
  setPin: noop,
  setDecoyPin: noop,
  setDecoyWallet: noop,
  checkPin: async () => false,
  disablePin: noop,
});

export function useLockSession(): LockSession {
  return useContext(LockContext);
}

/**
 * Covers Pearlet until the owner unlocks it, at launch and after 30 seconds
 * in the background. With a Pearlet PIN set, the PIN unlocks every wallet
 * and the decoy PIN only the decoy wallets; otherwise App lock uses device
 * authentication.
 */
export default function AppLock({ children }: { children: ReactNode }) {
  const { preferences, loaded } = usePreferences();
  const [config, setConfig] = useState<LockConfig | null | undefined>(undefined);
  const [locked, setLocked] = useState(false);
  const [mode, setMode] = useState<LockMode>('full');
  // Bumped when the wallets are erased, so the app reloads.
  const [epoch, setEpoch] = useState(0);
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState('');
  const [unlocking, setUnlocking] = useState(false);
  const [now, setNow] = useState(Date.now());
  const decidedInitial = useRef(false);
  const backgroundedAt = useRef<number | null>(null);
  const configRef = useRef<LockConfig | null>(null);
  configRef.current = config ?? null;
  const enabled = useRef(preferences.appLock);
  enabled.current = preferences.appLock || Boolean(config);

  // A PIN entry that exists but cannot be read keeps Pearlet locked (fail closed).
  const [readFailed, setReadFailed] = useState(false);
  const loadConfig = useCallback(() => {
    readLockConfig().then((value) => {
      setReadFailed(false);
      setConfig(value);
    }).catch(() => setReadFailed(true));
  }, []);
  useEffect(loadConfig, [loadConfig]);

  useEffect(() => {
    if (!loaded || config === undefined || decidedInitial.current) return;
    decidedInitial.current = true;
    const lockNow = Boolean(config) || preferences.appLock;
    setLocked(lockNow);
    setOpened(!lockNow);
  }, [loaded, config, preferences.appLock]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        backgroundedAt.current = Date.now();
      } else if (state === 'active') {
        if (shouldRelock(enabled.current, backgroundedAt.current, Date.now())) setLocked(true);
        backgroundedAt.current = null;
      }
    });
    return () => subscription.remove();
  }, []);

  // Tick once a second while a wrong-PIN wait is running.
  const retryAt = config?.retryAt ?? 0;
  useEffect(() => {
    if (!locked || retryAt <= Date.now()) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [locked, retryAt]);

  async function unlockWithDevice() {
    if (unlocking) return;
    setUnlocking(true);
    setError('');
    try {
      await requireDeviceAuthentication('unlock');
      haptic('success');
      setLocked(false);
      setOpened(true);
    } catch (failure) {
      haptic('error');
      setError(failure instanceof Error ? failure.message : 'Could not unlock Pearlet.');
    } finally {
      setUnlocking(false);
    }
  }

  useEffect(() => {
    if (locked && !config && AppState.currentState === 'active') void unlockWithDevice();
    // Prompt once each time the lock appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locked]);

  // Writes run one at a time, each from the latest saved value, so quick changes never overwrite each other.
  const writes = useRef<Promise<void>>(Promise.resolve());
  function update(change: (current: LockConfig | null) => LockConfig | null): Promise<void> {
    const run = writes.current.then(async () => {
      const next = change(configRef.current);
      if (!next || next === configRef.current) return;
      await saveLockConfig(next);
      configRef.current = next;
      setConfig(next);
    });
    writes.current = run.catch(() => {});
    return run;
  }

  async function unlockWithPin(pin: string) {
    const current = configRef.current;
    if (!current || unlocking || current.retryAt > Date.now()) return;
    setUnlocking(true);
    setError('');
    try {
      const opens = await matchPin(current, pin);
      if (!opens) {
        haptic('error');
        await update((latest) => {
          if (!latest) return latest;
          const failures = latest.failures + 1;
          const wait = retryDelayMs(failures);
          return { ...latest, failures, retryAt: wait ? Date.now() + wait : 0 };
        }).catch(() => {});
        setNow(Date.now());
        setError('Wrong PIN.');
        return;
      }
      await update((latest) => latest && (latest.failures || latest.retryAt) ? { ...latest, failures: 0, retryAt: 0 } : latest).catch(() => {});
      haptic('success');
      setMode(opens);
      setLocked(false);
      setOpened(true);
    } finally {
      setUnlocking(false);
    }
  }

  function forgotPin() {
    Alert.alert(
      'Erase Pearlet?',
      'Without the PIN, the only way back in is to erase every wallet on this device and restore them from their recovery phrases.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Erase all wallets',
          style: 'destructive',
          onPress: () => void (async () => {
            try {
              await eraseAllWallets();
              await clearLockConfig();
              setReadFailed(false);
              setConfig(null);
              setMode('full');
              setEpoch((value) => value + 1);
              setLocked(false);
              setOpened(true);
              setError('');
            } catch (failure) {
              setError(failure instanceof Error ? failure.message : 'Could not erase the wallets.');
            }
          })(),
        },
      ],
    );
  }

  const setPin = useCallback(async (pin: string) => {
    const current = configRef.current;
    if (!current) {
      const salt = await getRandomBytesAsync(16);
      try {
        const created = await createLockConfig(pin, salt);
        await update(() => created);
      } finally {
        salt.fill(0);
      }
      setMode('full');
      return;
    }
    const hash = await hashPin(pin, current.salt, current.iterations);
    if (mode === 'decoy') {
      // Matching the other PIN must look exactly like success, or this screen would confirm a guess.
      await update((latest) => latest && latest.pin !== hash ? { ...latest, decoy: hash } : latest);
    } else {
      if (hash === current.decoy) throw new Error('This is your decoy PIN. Choose a different one.');
      await update((latest) => latest && { ...latest, pin: hash });
    }
  }, [mode]);

  const setDecoyPin = useCallback(async (pin: string | null) => {
    const current = configRef.current;
    if (!current || mode !== 'full') throw new Error('Set a Pearlet PIN first.');
    if (pin === null) {
      await update((latest) => latest && { ...latest, decoy: null });
      return;
    }
    const hash = await hashPin(pin, current.salt, current.iterations);
    if (hash === current.pin) throw new Error('The decoy PIN must differ from your PIN.');
    await update((latest) => latest && { ...latest, decoy: hash });
  }, [mode]);

  const setDecoyWallet = useCallback(async (network: LockNetwork, id: string, decoy: boolean) => {
    await update((latest) => {
      if (!latest) return latest;
      const list = latest.decoyWallets[network].filter((item) => item !== id);
      return { ...latest, decoyWallets: { ...latest.decoyWallets, [network]: decoy ? [...list, id] : list } };
    });
  }, []);

  const checkPin = useCallback(async (pin: string) => {
    const current = configRef.current;
    if (!current) return false;
    return (await matchPin(current, pin)) === mode;
  }, [mode]);

  const disablePin = useCallback(async () => {
    if (mode !== 'full') throw new Error('Enter your PIN to change this.');
    await clearLockConfig();
    setConfig(null);
  }, [mode]);

  const session = useMemo<LockSession>(() => ({
    mode,
    pinEnabled: Boolean(config),
    hasDecoy: mode === 'full' && Boolean(config?.decoy),
    decoyWallets: config?.decoyWallets ?? { mainnet: [], testnet2: [] },
    setPin,
    setDecoyPin,
    setDecoyWallet,
    checkPin,
    disablePin,
  }), [mode, config, setPin, setDecoyPin, setDecoyWallet, checkPin, disablePin]);

  if (readFailed) {
    return (
      <View style={styles.lock}>
        <PearlBackdrop />
        <Text style={styles.title}>Pearlet is locked</Text>
        <Text accessibilityRole="alert" style={styles.error}>Pearlet could not read its PIN. Try again.</Text>
        <PressScale accessibilityRole="button" onPress={loadConfig} feedback="medium" style={styles.button}>
          <PearlButtonFill variant="primary" />
          <Text style={styles.buttonText}>Try again</Text>
        </PressScale>
        <Pressable accessibilityRole="button" onPress={forgotPin} style={styles.forgot}>
          <Text style={styles.forgotText}>Forgot PIN?</Text>
        </Pressable>
      </View>
    );
  }

  if (!loaded || config === undefined) {
    return (
      <View style={styles.cover}>
        <PearlLoader />
      </View>
    );
  }

  const waitSeconds = config && config.retryAt > now ? Math.ceil((config.retryAt - now) / 1000) : 0;

  return (
    <LockContext.Provider value={session}>
      {/* Nothing loads before the first unlock; a new mode reloads the wallets it may see. */}
      {opened ? <View key={mode + ':' + epoch} style={styles.fill}>{children}</View> : null}
      <Modal visible={locked} animationType="fade" presentationStyle="fullScreen" onRequestClose={() => {}}>
        <View style={styles.lock} accessibilityViewIsModal>
          <PearlBackdrop />
          {config ? (
            <>
              <PinPad
                title="Enter your PIN"
                error={waitSeconds ? 'Too many tries. Wait ' + waitSeconds + ' s.' : error}
                busy={unlocking || waitSeconds > 0}
                onComplete={(pin) => void unlockWithPin(pin)}
              />
              <Pressable accessibilityRole="button" onPress={forgotPin} style={styles.forgot}>
                <Text style={styles.forgotText}>Forgot PIN?</Text>
              </Pressable>
            </>
          ) : (
            <>
              <PearlLoader label="Pearlet is locked" />
              <Text style={styles.title}>Pearlet is locked</Text>
              {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
              <PressScale
                accessibilityRole="button"
                accessibilityLabel="Unlock Pearlet"
                disabled={unlocking}
                onPress={() => void unlockWithDevice()}
                feedback="medium"
                style={styles.button}
              >
                <PearlButtonFill variant="primary" />
                <Text style={styles.buttonText}>{unlocking ? 'Unlocking…' : 'Unlock'}</Text>
              </PressScale>
            </>
          )}
        </View>
      </Modal>
    </LockContext.Provider>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  cover: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center' },
  lock: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 18, paddingHorizontal: 32 },
  title: { color: palette.ink, fontSize: 20, fontWeight: '600', letterSpacing: -0.3, marginTop: -12 },
  error: { color: palette.danger, fontSize: 14, lineHeight: 20, textAlign: 'center' },
  forgot: { paddingVertical: 10, paddingHorizontal: 16 },
  forgotText: { color: palette.accent, fontSize: 15, fontWeight: '600' },
  button: {
    minWidth: 200,
    height: 54,
    borderRadius: 27,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: palette.glassBorder,
    boxShadow: '0 8px 24px rgba(40, 28, 66, 0.12)',
  },
  buttonText: { color: palette.ink, fontSize: 16, fontWeight: '600' },
});
