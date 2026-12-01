import { AccountEmailRequest } from '../components/account-email-request';

export default function ResendVerification() {
  return (
    <AccountEmailRequest
      path="/auth/resend-verification"
      title="Verify your email"
      intro="Enter your email and we will send the verification link again. The link opens on the BML website."
      submitLabel="Send verification link"
      confirmation="If that address has an account, we have sent it a link."
    />
  );
}
