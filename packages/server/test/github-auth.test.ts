import { describe, expect, it } from 'vitest';
import { GitHubAuth, TokenCipher } from '../src/session.ts';
import type { Project, Session } from '../src/db/schema.ts';

const cipher = new TokenCipher('s3cret');
const proj = { repo: 'acme/web' } as Project;
const sess = (token: string | null) => ({ id: 'sid', githubToken: token ? cipher.encrypt(token) : null } as Session);

function fakeGitHub(perms: Record<string, unknown> | null, calls: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/login/oauth/access_token')) return Response.json({ access_token: 'user-token' });
    if (url.endsWith('/user')) return Response.json({ login: 'sam', name: 'Sam', avatar_url: 'https://x/a.png' });
    if (url.includes('/repos/')) return perms ? Response.json({ permissions: perms }) : new Response('not found', { status: 404 });
    return new Response('?', { status: 500 });
  }) as typeof fetch;
}

describe('GitHubAuth', () => {
  it('builds the authorize URL with state and callback', () => {
    const url = new URL(new GitHubAuth({ clientId: 'cid', clientSecret: 'x', cipher }).loginUrl('st', 'https://pp.example/auth/callback'));
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('cid');
    expect(url.searchParams.get('state')).toBe('st');
    expect(url.searchParams.get('redirect_uri')).toBe('https://pp.example/auth/callback');
  });

  it('exchanges the code for a user', async () => {
    const auth = new GitHubAuth({ clientId: 'cid', clientSecret: 'x', cipher, fetchFn: fakeGitHub({}) });
    expect(await auth.handleCallback('code', 'cb')).toEqual({ login: 'sam', name: 'Sam', avatarUrl: 'https://x/a.png', token: 'user-token' });
  });

  it('maps repo permissions and caches the answer', async () => {
    const calls: string[] = [];
    const write = new GitHubAuth({ clientId: 'c', clientSecret: 's', cipher, fetchFn: fakeGitHub({ push: true, pull: true }, calls) });
    expect(await write.permission(sess('t'), proj)).toBe('write');
    expect(await write.permission(sess('t'), proj)).toBe('write');
    expect(calls).toHaveLength(1);
    expect(await new GitHubAuth({ clientId: 'c', clientSecret: 's', cipher, fetchFn: fakeGitHub({ pull: true }) }).permission(sess('t'), proj)).toBe('read');
    expect(await new GitHubAuth({ clientId: 'c', clientSecret: 's', cipher, fetchFn: fakeGitHub(null) }).permission(sess('t'), proj)).toBe('none');
    expect(await write.permission(sess(null), proj)).toBe('none');
    expect(await write.permission(sess('t'), { repo: null } as Project)).toBe('none');
  });

  it('asks for a new sign-in when the GitHub token has expired', async () => {
    const expired = (async () => new Response('Bad credentials', { status: 401 })) as unknown as typeof fetch;
    const auth = new GitHubAuth({ clientId: 'c', clientSecret: 's', cipher, fetchFn: expired });
    await expect(auth.permission(sess('old-token'), proj)).rejects.toMatchObject({ status: 401 });
  });
});

describe('TokenCipher', () => {
  it('round-trips and rejects tampering or the wrong key', () => {
    const sealed = cipher.encrypt('ghu_abc');
    expect(cipher.decrypt(sealed)).toBe('ghu_abc');
    expect(new TokenCipher('other').decrypt(sealed)).toBeNull();
    expect(cipher.decrypt(sealed.slice(0, -2) + 'AA')).toBeNull();
  });
});
