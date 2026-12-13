import { Signer } from '@aws-sdk/rds-signer';

/** Returns a password for a new database connection. */
export type PasswordFn = () => Promise<string>;

/**
 * Sign in to Amazon RDS with IAM (DATABASE_IAM_AUTH=true). Each new connection gets
 * a fresh 15-minute login token, made from the usual AWS credentials chain.
 * DATABASE_URL must have no password, and must check the server's certificate.
 */
export function iamPassword(databaseUrl: string, region: string | undefined): PasswordFn {
  const url = new URL(databaseUrl);
  if (url.password) throw new Error('Remove the password from DATABASE_URL when DATABASE_IAM_AUTH=true');
  if (!url.username) throw new Error('DATABASE_URL needs a user name when DATABASE_IAM_AUTH=true');
  if (url.searchParams.get('sslmode') !== 'verify-full' || !url.searchParams.get('sslrootcert')) {
    throw new Error('DATABASE_URL needs sslmode=verify-full and sslrootcert when DATABASE_IAM_AUTH=true, '
      + 'for example ?sslmode=verify-full&sslrootcert=/app/certs/aws-rds-global-bundle.pem');
  }
  if (!region) throw new Error('Set AWS_REGION when DATABASE_IAM_AUTH=true');
  const signer = new Signer({
    hostname: url.hostname,
    port: Number(url.port || 5432),
    username: decodeURIComponent(url.username),
    region,
  });
  return () => signer.getAuthToken();
}
