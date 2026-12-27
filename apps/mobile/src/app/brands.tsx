import { router } from 'expo-router';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { Guard } from '../components/Guard';
import { Avatar, EmptyView } from '../components/ui';
import { useSession } from '../session';
import { colors, TOUCH } from '../theme';

function BrandList() {
  const { me, slug, selectBrand } = useSession();
  const brands = me?.brands ?? [];
  return (
    <FlatList
      data={brands}
      keyExtractor={(b) => b.slug}
      contentContainerStyle={brands.length === 0 ? { flex: 1 } : { paddingVertical: 8 }}
      ListHeaderComponent={
        brands.length > 0 ? (
          <Text style={styles.hint}>Which brand do you want to work on? You can switch later.</Text>
        ) : undefined
      }
      ListEmptyComponent={
        <EmptyView
          icon={'🏷\uFE0F'}
          title="No brands yet"
          text="Your account is not part of any brand. Ask the brand owner to invite you, then open the app again."
        />
      }
      renderItem={({ item }) => (
        <Pressable
          testID={`brand-${item.slug}`}
          accessibilityRole="button"
          onPress={() => void selectBrand(item.slug).then(() => router.replace('/home'))}
          style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }]}
        >
          <Avatar name={item.name} size={48} />
          <View style={{ flex: 1 }}>
            <Text style={styles.name}>{item.name}</Text>
            <Text style={styles.meta}>
              {capitalise(item.role)} · {item.canReply ? 'Can reply' : 'View only'}
            </Text>
          </View>
          {item.slug === slug ? <Text style={styles.current}>Current</Text> : null}
          <Text style={styles.chev}>›</Text>
        </Pressable>
      )}
      ItemSeparatorComponent={() => <View style={styles.sep} />}
    />
  );
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export default function Brands() {
  return (
    <Guard needBrand={false}>
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
        <BrandList />
      </View>
    </Guard>
  );
}

const styles = StyleSheet.create({
  hint: { color: colors.muted, fontSize: 15, paddingHorizontal: 20, paddingVertical: 12 },
  row: {
    minHeight: TOUCH + 24,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingHorizontal: 20,
    paddingVertical: 12,
  },
  name: { fontSize: 17, fontWeight: '600', color: colors.text },
  meta: { fontSize: 14, color: colors.muted, marginTop: 2 },
  current: { color: colors.brand, fontWeight: '600', fontSize: 13 },
  chev: { fontSize: 26, color: colors.muted },
  sep: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginLeft: 82 },
});
