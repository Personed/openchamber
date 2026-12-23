import React from 'react';
import { loadDesktopSettings, updateDesktopSettings } from '@/lib/persistence';
import { captureRuntimeInstance } from '@/lib/runtime-switch';

interface Values {
  smartDreamingEnabled: boolean;
  idleCompactionEnabled: boolean;
  idleMaintenanceDailyLimit: number;
}

export const useMaintenanceSettings = () => {
  const [values, setValues] = React.useState<Values | null>(null);
  const [failed, setFailed] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  React.useEffect(() => {
    let mounted = true;
    void loadDesktopSettings({ fresh: true }).then((data) => {
      if (!mounted) return;
      if (!data) { setFailed(true); return; }
      setValues({
        smartDreamingEnabled: data.smartDreamingEnabled === true,
        idleCompactionEnabled: data.idleCompactionEnabled === true,
        idleMaintenanceDailyLimit: data.idleMaintenanceDailyLimit ?? 6,
      });
    }, () => { if (mounted) setFailed(true); });
    return () => { mounted = false; };
  }, []);

  const save = async (change: Partial<Values>) => {
    if (!values || saving) return;
    const current = captureRuntimeInstance();
    setSaving(true);
    setValues({ ...values, ...change });
    const { ok } = await updateDesktopSettings(change).catch(() => ({ ok: false }));
    if (!current()) return;
    if (!ok) setValues(values);
    setFailed(!ok);
    setSaving(false);
  };
  return { values, failed, saving, save };
};
