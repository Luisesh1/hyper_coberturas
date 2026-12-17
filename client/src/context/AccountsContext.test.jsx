import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountsProvider, useAccounts } from './AccountsContext';

const { settingsApi } = vi.hoisted(() => ({ settingsApi: { getHyperliquidAccounts: vi.fn() } }));
vi.mock('../services/api', () => ({ settingsApi }));
const { addNotification } = vi.hoisted(() => ({ addNotification: vi.fn() }));
vi.mock('./NotificationsContext', () => ({ useNotifications: () => ({ addNotification }) }));

describe('AccountsContext', () => {
  beforeEach(() => vi.clearAllMocks());

  it('un fallo al recargar se cuenta y no borra las cuentas que ya se conocen', async () => {
    settingsApi.getHyperliquidAccounts.mockResolvedValueOnce([{ id: 1 }]).mockRejectedValueOnce(new Error('sin red')).mockResolvedValueOnce([]);
    const { result } = renderHook(() => useAccounts(), { wrapper: AccountsProvider });
    await waitFor(() => expect(result.current.accounts).toHaveLength(1));
    await act(() => result.current.refreshAccounts());
    expect(result.current.accounts).toHaveLength(1);
    expect(result.current.accountsError).toBe('sin red');
    await act(() => result.current.refreshAccounts());
    expect(result.current.accounts).toHaveLength(0);
    expect(result.current.accountsError).toBe('');
  });
});
