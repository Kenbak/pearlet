import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import Feather from './Feather';
import { pinLength } from './lock-core';
import { PressScale, haptic } from './motion';
import { palette } from './PearlDesign';

const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'delete'] as const;

/**
 * Six dots and a number pad. Calls `onComplete` with the six digits, then
 * clears; `resetKey` clears it from outside (after a wrong PIN, for example).
 */
export default function PinPad({ title, hint, error, busy = false, onComplete, resetKey }: {
  title: string;
  hint?: string;
  error?: string;
  busy?: boolean;
  onComplete: (pin: string) => void;
  resetKey?: unknown;
}) {
  const [digits, setDigits] = useState('');

  useEffect(() => {
    setDigits('');
  }, [resetKey]);

  function press(key: string) {
    if (busy) return;
    if (key === 'delete') {
      setDigits((current) => current.slice(0, -1));
      return;
    }
    const next = (digits + key).slice(0, pinLength);
    setDigits(next);
    if (next.length === pinLength) {
      onComplete(next);
      setDigits('');
    }
  }

  return (
    <View style={styles.container}>
      <Text accessibilityRole="header" style={styles.title}>{title}</Text>
      {hint ? <Text style={styles.hint}>{hint}</Text> : null}
      <View
        accessible
        accessibilityLabel={digits.length + ' of ' + pinLength + ' digits entered'}
        style={styles.dots}
      >
        {Array.from({ length: pinLength }, (_, index) => (
          <View key={index} style={[styles.dot, index < digits.length && styles.dotFilled]} />
        ))}
      </View>
      <Text accessibilityRole="alert" style={styles.error}>{error ?? ''}</Text>
      <View style={styles.pad}>
        {keys.map((key, index) => key === '' ? <View key={index} style={styles.key} /> : (
          <PressScale
            key={index}
            accessibilityRole="button"
            accessibilityLabel={key === 'delete' ? 'Delete' : key}
            disabled={busy || (key === 'delete' && !digits.length)}
            feedback={null}
            onPress={() => {
              haptic('selection');
              press(key);
            }}
            scaleTo={0.9}
            style={[styles.key, key !== 'delete' && styles.digitKey]}
          >
            {key === 'delete'
              ? <Feather name="delete" size={22} color={palette.ink} strokeWidth={1.8} />
              : <Text style={styles.keyText}>{key}</Text>}
          </PressScale>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { alignItems: 'center', gap: 14, width: '100%' },
  title: { color: palette.ink, fontSize: 20, fontWeight: '600', letterSpacing: -0.3, textAlign: 'center' },
  hint: { color: palette.muted, fontSize: 14, lineHeight: 20, textAlign: 'center', paddingHorizontal: 12 },
  dots: { flexDirection: 'row', gap: 14, marginTop: 6 },
  dot: { width: 13, height: 13, borderRadius: 7, borderWidth: 1.5, borderColor: palette.accent },
  dotFilled: { backgroundColor: palette.accent },
  error: { minHeight: 20, color: palette.danger, fontSize: 14, textAlign: 'center' },
  pad: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', width: 276, gap: 14 },
  key: { width: 76, height: 76, borderRadius: 38, alignItems: 'center', justifyContent: 'center' },
  digitKey: { backgroundColor: palette.glassStrong, borderWidth: 1, borderColor: palette.glassBorder },
  keyText: { color: palette.ink, fontSize: 28, fontWeight: '400', fontVariant: ['tabular-nums'] },
});
