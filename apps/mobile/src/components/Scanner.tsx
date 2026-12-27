import { CameraView, useCameraPermissions } from 'expo-camera';
import { useRef } from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';
import { colors, radius } from '../theme';
import { Button } from './ui';

/** Camera box that reads QR codes. The web build uses Scanner.web.tsx (no camera). */
export function Scanner({ onScan, paused }: { onScan: (text: string) => void; paused: boolean }) {
  const [permission, requestPermission] = useCameraPermissions();
  const last = useRef<{ text: string; at: number } | null>(null);

  if (!permission) {
    return <View style={[styles.box, styles.placeholder]} />;
  }
  if (!permission.granted) {
    return (
      <View style={[styles.box, styles.placeholder]}>
        <Text style={styles.icon}>{'📷'}</Text>
        <Text style={styles.text}>Allow the camera to scan the QR code on your computer.</Text>
        <Button
          title={permission.canAskAgain ? 'Allow camera' : 'Open phone settings'}
          onPress={() =>
            permission.canAskAgain ? void requestPermission() : void Linking.openSettings()
          }
          testID="pair-allow-camera"
          style={{ alignSelf: 'stretch', marginTop: 12 }}
        />
      </View>
    );
  }
  return (
    <View style={styles.box}>
      <CameraView
        style={StyleSheet.absoluteFill}
        facing="back"
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        onBarcodeScanned={
          paused
            ? undefined
            : ({ data }) => {
                // The same code is reported many times a second; react once per few seconds.
                const now = Date.now();
                if (last.current && last.current.text === data && now - last.current.at < 3000) {
                  return;
                }
                last.current = { text: data, at: now };
                onScan(data);
              }
        }
      />
      <View pointerEvents="none" style={styles.frame} />
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    width: '100%',
    aspectRatio: 1,
    maxHeight: 340,
    borderRadius: radius.lg,
    overflow: 'hidden',
    backgroundColor: '#000',
    alignSelf: 'center',
  },
  placeholder: {
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  icon: { fontSize: 40, marginBottom: 8 },
  text: { color: colors.text, fontSize: 15, textAlign: 'center', lineHeight: 21 },
  frame: {
    position: 'absolute',
    top: '18%',
    left: '18%',
    right: '18%',
    bottom: '18%',
    borderWidth: 3,
    borderColor: colors.accent,
    borderRadius: radius.md,
  },
});
