import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AuthProvider } from '../lib/auth-context';

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <AuthProvider>
        <StatusBar style="light" />
        <Stack screenOptions={{ headerStyle: { backgroundColor: '#1e40af' }, headerTintColor: '#fff' }}>
          <Stack.Screen name="index" options={{ headerShown: false }} />
          <Stack.Screen name="login" options={{ title: 'Sign in' }} />
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen name="products/[slug]" options={{ title: 'Product' }} />
          <Stack.Screen name="cart" options={{ title: 'Cart' }} />
          <Stack.Screen name="jobs/index" options={{ title: 'My deliveries' }} />
          <Stack.Screen name="jobs/[id]" options={{ title: 'Job' }} />
          <Stack.Screen name="realestate/[slug]" options={{ title: 'Property' }} />
        </Stack>
      </AuthProvider>
    </SafeAreaProvider>
  );
}
