import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionGuard } from '../components/session-guard';
import { AuthProvider } from '../lib/auth-context';

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <AuthProvider>
        <SessionGuard />
        <StatusBar style="light" />
        <Stack screenOptions={{ headerStyle: { backgroundColor: '#1e40af' }, headerTintColor: '#fff' }}>
          <Stack.Screen name="index" options={{ headerShown: false }} />
          <Stack.Screen name="login" options={{ title: 'Sign in' }} />
          <Stack.Screen name="forgot-password" options={{ title: 'Reset password' }} />
          <Stack.Screen name="resend-verification" options={{ title: 'Verify email' }} />
          <Stack.Screen name="reset-password" options={{ title: 'New password' }} />
          <Stack.Screen name="verify-email" options={{ title: 'Email verification' }} />
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen name="products/[slug]" options={{ title: 'Product' }} />
          <Stack.Screen name="cart" options={{ title: 'Cart' }} />
          <Stack.Screen name="jobs/index" options={{ title: 'My deliveries' }} />
          <Stack.Screen name="jobs/unclaimed" options={{ title: 'Unclaimed jobs' }} />
          <Stack.Screen name="jobs/[id]" options={{ title: 'Job' }} />
          <Stack.Screen name="deliveries/[id]" options={{ title: 'Delivery' }} />
          <Stack.Screen name="earnings" options={{ title: 'My earnings' }} />
          <Stack.Screen name="driver-setup/apply" options={{ title: 'Driver application' }} />
          <Stack.Screen name="driver-setup/profile" options={{ title: 'My details' }} />
          <Stack.Screen name="driver-setup/vehicles" options={{ title: 'My vehicles' }} />
          <Stack.Screen name="driver-setup/areas" options={{ title: 'Areas I cover' }} />
          <Stack.Screen name="realestate/[slug]" options={{ title: 'Property' }} />
          <Stack.Screen name="property-seeker/saved" options={{ title: 'Saved properties' }} />
          <Stack.Screen name="property-seeker/enquiries/index" options={{ title: 'My inquiries' }} />
          <Stack.Screen name="property-seeker/enquiries/[id]" options={{ title: 'Inquiry' }} />
          <Stack.Screen name="property-seeker/viewings/index" options={{ title: 'My viewings' }} />
          <Stack.Screen name="property-seeker/viewings/[id]" options={{ title: 'Viewing' }} />
          <Stack.Screen name="messages/index" options={{ title: 'Messages' }} />
          <Stack.Screen name="messages/[id]" options={{ title: 'Conversation' }} />
          <Stack.Screen name="notifications" options={{ title: 'Notifications' }} />
          <Stack.Screen name="notification-preferences" options={{ title: 'Notification settings' }} />
          <Stack.Screen name="property-seeker/saved-searches" options={{ title: 'Saved searches' }} />
          <Stack.Screen name="property-seeker/recent" options={{ title: 'Recently viewed' }} />
          <Stack.Screen name="property-seeker/search" options={{ title: 'Saved search' }} />
        </Stack>
      </AuthProvider>
    </SafeAreaProvider>
  );
}
