import { Tabs } from 'expo-router';
import { Text, type ColorValue } from 'react-native';
import { Guard } from '../../components/Guard';
import { useSession } from '../../session';
import { colors } from '../../theme';

function TabIcon({ glyph, color }: { glyph: string; color: ColorValue }) {
  return <Text style={{ color, fontSize: 22, lineHeight: 26 }}>{glyph}</Text>;
}

function TabsInner() {
  const { brand } = useSession();
  return (
    <Tabs
      screenOptions={{
        headerStyle: { backgroundColor: colors.brand },
        headerTintColor: colors.white,
        headerTitleStyle: { fontWeight: '700' },
        tabBarActiveTintColor: colors.brand,
        tabBarInactiveTintColor: colors.muted,
        tabBarLabelStyle: { fontSize: 12, fontWeight: '600' },
        tabBarStyle: { minHeight: 60 },
        sceneStyle: { backgroundColor: colors.bg },
      }}
    >
      <Tabs.Screen
        name="home"
        options={{
          title: brand?.name ?? 'Home',
          tabBarLabel: 'Home',
          tabBarButtonTestID: 'tab-home',
          tabBarIcon: ({ color }) => <TabIcon glyph={'⌂\uFE0E'} color={color} />,
        }}
      />
      <Tabs.Screen
        name="inbox"
        options={{
          title: 'Inbox',
          tabBarButtonTestID: 'tab-inbox',
          tabBarIcon: ({ color }) => <TabIcon glyph={'✉\uFE0E'} color={color} />,
        }}
      />
      <Tabs.Screen
        name="settings"
        options={{
          title: 'Settings',
          tabBarButtonTestID: 'tab-settings',
          tabBarIcon: ({ color }) => <TabIcon glyph={'⚙\uFE0E'} color={color} />,
        }}
      />
    </Tabs>
  );
}

export default function TabsLayout() {
  return (
    <Guard>
      <TabsInner />
    </Guard>
  );
}
