
import React, { createContext, useContext, useState, useCallback, ReactNode } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { CheckCircle, AlertCircle, Info, X } from 'lucide-react';

type ToastType = 'success' | 'error' | 'info';

interface Toast {
  id: string;
  message: string;
  type: ToastType;
}

interface ToastContextType {
  showToast: (message: string, type?: ToastType) => void;
}

const ToastContext = createContext<ToastContextType | undefined>(undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);

  const showToast = useCallback((message: string, type: ToastType = 'info') => {
    const id = Math.random().toString(36).substring(2, 9);
    setToasts(prev => [...prev, { id, message, type }]);
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 4000);
  }, []);

  const removeToast = useCallback((id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  return (
    <ToastContext.Provider value={{ showToast }}>
      {children}
      <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[2000] flex flex-col gap-2 items-center pointer-events-none w-full max-w-md px-3">
        <AnimatePresence>
          {toasts.map(toast => (
            <motion.div
              key={toast.id}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
              role={toast.type === 'error' ? 'alert' : 'status'}
              className="pointer-events-auto flex items-center gap-3 px-3 py-2 bg-surface-card border border-border rounded-xl shadow-sm w-full max-w-full text-text-primary"
            >
              <div className={`absolute left-0 top-0 bottom-0 w-1.5 ${
                toast.type === 'success' ? 'bg-emerald-500' :
                toast.type === 'error' ? 'bg-rose-500' :
                'bg-blue-500'
              }`} />

              <div className={`p-2 rounded-lg shrink-0 ${
                toast.type === 'success' ? 'bg-success-soft text-success-text' :
                toast.type === 'error' ? 'bg-danger-soft text-danger-text' :
                'bg-surface-subtle text-accent-ink'
              }`}>
                {toast.type === 'success' ? <CheckCircle size={18} className="stroke-[2.5]" /> :
                 toast.type === 'error' ? <AlertCircle size={18} className="stroke-[2.5]" /> :
                 <Info size={18} className="stroke-[2.5]" />}
              </div>
              <p className="flex-1 min-w-0 text-sm font-medium text-text-primary leading-snug break-words">
                {toast.message}
              </p>
              <button 
                onClick={() => removeToast(toast.id)}
                type="button"
                aria-label="Hinweis schließen"
                className="size-11 sm:size-8 flex items-center justify-center hover:bg-surface-subtle rounded-lg text-text-secondary transition-colors shrink-0 focus-visible:outline-2 focus-visible:outline-focus-ring"
              >
                <X size={14} className="stroke-[2.5]" />
              </button>
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const context = useContext(ToastContext);
  if (!context) throw new Error('useToast must be used within ToastProvider');
  return context;
}
