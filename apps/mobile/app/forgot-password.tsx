import { AccountEmailRequest } from '../components/account-email-request';

export default function ForgotPassword() {
  return (
    <AccountEmailRequest
      path="/auth/forgot-password"
      title="Reset your password"
      intro="Enter your email and we will send you a link to choose a new password. The link opens on the BML website."
      submitLabel="Send reset link"
      confirmation="If that address has an account, we have sent it a link."
    />
  );
}
