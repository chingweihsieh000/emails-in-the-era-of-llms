import {
  createContext, useContext, useMemo, ReactNode,
  useEffect, useState,
  useCallback,
} from 'react';
import { LoadingOverlay } from '@mantine/core';
import { useStorageEngine } from '../../storage/storageEngineHooks';
import { StoredUser, UserWrapped } from '../../storage/engines/types';
import { isCloudStorageEngine } from '../../storage/engines/utils';
import type { SupabaseStorageEngine } from '../../storage/engines/SupabaseStorageEngine';

// Defines default AuthContextValue
interface AuthContextValue {
  user: UserWrapped;
  logout: () => Promise<void>;
  triggerAuth: () => void;
  verifyAdminStatus: (inputUser: UserWrapped) => Promise<boolean>;
  }

// Initializes AuthContext
const AuthContext = createContext<AuthContextValue>({
  user: {
    user: null,
    determiningStatus: false,
    isAdmin: false,
    adminVerification: false,
  },
  logout: async () => {},
  triggerAuth: () => {},
  verifyAdminStatus: () => Promise.resolve(false),
});

// Firebase auth context
export const useAuth = () => useContext(AuthContext);

// Defines the functions that are exposed in this hook.
export function AuthProvider({ children } : { children: ReactNode }) {
  // Default non-user when loading
  const loadingNullUser : UserWrapped = {
    user: null,
    determiningStatus: true,
    isAdmin: false,
    adminVerification: false,
  };

  // Default non-user when not loading
  const nonLoadingNullUser : UserWrapped = {
    user: null,
    determiningStatus: false,
    isAdmin: false,
    adminVerification: false,
  };

  // Non-auth User
  const nonAuthUser : UserWrapped = {
    user: {
      email: 'fakeEmail@fake.com',
      uid: 'fakeUid',
    },
    determiningStatus: false,
    isAdmin: true,
    adminVerification: true,
  };

  const [user, setUser] = useState(loadingNullUser);
  const [enableAuthTrigger, setEnableAuthTrigger] = useState(false);
  const { storageEngine } = useStorageEngine();

  // Logs the user out by removing the user and navigating to '/login'
  const logout = async () => {
    if (storageEngine && isCloudStorageEngine(storageEngine)) {
      try {
        await storageEngine.logout();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (error: any) {
        console.error(`There was an issue signing-out the user: ${error.message}`);
      } finally {
        setUser(nonLoadingNullUser);
      }
    }
  };

  const triggerAuth = useCallback(() => {
    setEnableAuthTrigger(true);
  }, []);

  // This useEffect checks for an existing Supabase session on mount since it requires a redirect to login
  useEffect(() => {
    const checkSession = async () => {
      if (storageEngine?.getEngine() === 'supabase') {
        try {
          await (storageEngine as SupabaseStorageEngine).getSession();
        } catch (err) {
          // optional: log or handle errors
          console.error('Supabase session check failed', err);
        }
      }
    };
    checkSession();
  }, [storageEngine, triggerAuth]);

  const verifyAdminStatus = async (inputUser: UserWrapped) => {
    if (storageEngine && isCloudStorageEngine(storageEngine)) {
      return await storageEngine.validateUser(inputUser, true);
    }
    return false;
  };

  useEffect(() => {
    // Set initialUser
    setUser(loadingNullUser);

    // Handle auth state changes for Firebase
    const handleAuthStateChanged = async (cloudUser: StoredUser | null) => {
      // Participants are signed in anonymously (no email), so they can never be an admin. Skip the admin
      // check for them: it shows the loading screen again, which restarts the study while it is opening.
      if (cloudUser && !cloudUser.email) {
        setUser({
          user: cloudUser,
          determiningStatus: false,
          isAdmin: false,
          adminVerification: true,
        });
        return;
      }

      // Reset the user. This also gets called on signOut
      setUser((prevUser) => ({
        user: prevUser.user,
        isAdmin: prevUser.isAdmin,
        determiningStatus: true,
        adminVerification: false,
      }));
      if (cloudUser) {
        // Reach out to firebase to validate user
        const currUser: UserWrapped = {
          user: cloudUser,
          determiningStatus: false,
          isAdmin: false,
          adminVerification: true,
        };
        const isAdmin = await verifyAdminStatus(currUser);
        currUser.isAdmin = !!isAdmin;
        setUser(currUser);
      } else {
        // Nobody is signed in (yet). Not logout(): that would also sign out a participant in another tab
        setUser(nonLoadingNullUser);
      }
    };

    let cancelled = false;

    // Determine authentication listener based on storageEngine and authEnabled variable
    const determineAuthentication = async () => {
      if (storageEngine && isCloudStorageEngine(storageEngine)) {
        // Without an answer (bad connection) nothing is known about the login: ask again, the loading message stays
        let authInfo: { isEnabled: boolean } | undefined;
        let answered = false;
        while (!answered && !cancelled) {
          try {
            // eslint-disable-next-line no-await-in-loop
            authInfo = await storageEngine.getUserManagementData('authentication');
            answered = true;
          } catch (error) {
            console.warn('Could not read the login setting, trying again:', error);
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => { setTimeout(resolve, 3000); });
          }
        }
        if (cancelled) return () => {};
        if (authInfo?.isEnabled) {
          storageEngine?.unsubscribe(handleAuthStateChanged);
        } else {
          // Fix taken from ReVISit (commit fb63d4c0, in v2.4.3): with authentication on, the
          // placeholder admin user must not be set, or the admin check signs the real admin out.
          setUser(nonAuthUser);
        }
      } else if (storageEngine) {
        setUser(nonAuthUser);
      }
      return () => {};
    };

    const cleanupPromise = determineAuthentication();

    return () => {
      cancelled = true;
      cleanupPromise.then((cleanup) => cleanup());
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageEngine, enableAuthTrigger]);

  const value = useMemo(() => ({
    user,
    triggerAuth,
    logout,
    verifyAdminStatus,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [user]);

  return (
    <AuthContext.Provider value={value}>
      {user.determiningStatus ? <LoadingOverlay visible /> : children }
    </AuthContext.Provider>
  );
}
