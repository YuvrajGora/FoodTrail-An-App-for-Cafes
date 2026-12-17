import React from 'react';
import { ScrollView, StyleSheet, View, ViewStyle } from 'react-native';
import { SafeAreaView, type Edge } from 'react-native-safe-area-context';
import { colors } from '../theme/colors';

type ScreenProps = {
  children: React.ReactNode;
  contentStyle?: ViewStyle;
  edges?: Edge[];
  scrollable?: boolean;
};

export function Screen({
  children,
  contentStyle,
  edges = ['top', 'left', 'right'],
  scrollable = true,
}: ScreenProps) {
  return (
    <SafeAreaView edges={edges} style={styles.safe}>
      {scrollable ? (
        <ScrollView
          contentContainerStyle={[styles.content, contentStyle]}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          {children}
        </ScrollView>
      ) : (
        <View style={[styles.content, { flex: 1 }, contentStyle]}>{children}</View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.background },
  content: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 32, gap: 16 },
});
