import { createContext, useContext } from 'react';

export const UserEditContext = createContext<(name: string) => void>(() => {});

export const useMarkUserEdit = () => useContext(UserEditContext);
