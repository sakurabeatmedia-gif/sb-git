import { useState } from 'react';
import { api, setSession, takeReturnTo, type User } from '../lib/api';
import { navigate } from '../lib/router';
import { Button, Card, Input } from '../components/ui';

export default function Login({ mode, onLoggedIn, notice }: { mode: 'login' | 'signup'; onLoggedIn: () => void; notice?: string }) {
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (mode === 'signup') {
        const r = await api<{ token: string; user: User }>('/api/v1/auth/signup', {
          public: true, body: { username, email, password },
        });
        setSession(r.token, r.user);
      } else {
        const r = await api<{ token: string; user: User }>('/api/v1/auth/login', {
          public: true, body: { email: email || username, password },
        });
        setSession(r.token, r.user);
      }
      onLoggedIn();
      // Kembali ke halaman yang meminta login (mis. aksi tulis anon),
      // kalau ada; kalau tidak, ke home seperti sebelumnya.
      navigate(takeReturnTo() ?? '#/');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto mt-16 max-w-sm">
      <div className="mb-6 text-center">
        <span className="inline-flex h-12 w-12 items-center justify-center rounded-lg bg-[#1f6feb] text-lg font-bold text-white">SB</span>
        <h1 className="mt-4 text-2xl font-semibold text-[#e6edf3]">
          {mode === 'signup' ? 'Create your SB Git account' : 'Sign in to SB Git'}
        </h1>
        <p className="mt-1 text-sm text-[#7d8590]">Self-hosted git hosting — your code, your server.</p>
        {notice && <p className="mt-3 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm text-[#e6edf3]">{notice}</p>}
      </div>
      <Card className="p-5">
        <form onSubmit={submit} className="space-y-4">
          {mode === 'signup' && (
            <label className="block text-sm">
              <span className="mb-1 block text-[#e6edf3]">Username</span>
              <Input value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="username" />
            </label>
          )}
          <label className="block text-sm">
            <span className="mb-1 block text-[#e6edf3]">{mode === 'signup' ? 'Email' : 'Email or username'}</span>
            <Input value={email} onChange={(e) => setEmail(e.target.value)} required type={mode === 'signup' ? 'email' : 'text'} autoComplete="email" />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block text-[#e6edf3]">Password</span>
            <Input value={password} onChange={(e) => setPassword(e.target.value)} required type="password" autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} />
          </label>
          {error && <p className="text-sm text-[#f85149]">{error}</p>}
          <Button type="submit" variant="success" disabled={busy} className="w-full justify-center">
            {busy ? 'Please wait…' : mode === 'signup' ? 'Create account' : 'Sign in'}
          </Button>
        </form>
      </Card>
      <p className="mt-4 text-center text-sm text-[#7d8590]">
        {mode === 'signup' ? (
          <>Already have an account? <a href="#/login">Sign in</a></>
        ) : (
          <>New to SB Git? <a href="#/signup">Create an account</a></>
        )}
      </p>
    </div>
  );
}
