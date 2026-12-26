import { useState, useEffect } from 'react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useAuthStore } from '../../stores/useAuthStore';
import API from '../../services/api';
import { ShieldAlert, Music } from 'lucide-react';

export const SetupWizardModal = () => {
    const { t } = useTranslation(['admin', 'common']);
    const { mustChangePassword, checkAuth, logout, user } = useAuthStore();
    const isRootAdmin = !!user?.isRootAdmin;
    const [step, setStep] = useState(1);
    const [currentPassword, setCurrentPassword] = useState('');
    const [newPassword, setNewPassword] = useState('');
    const [confirmPass, setConfirmPass] = useState('');

    // Site Identity
    const [siteName, setSiteName] = useState('');
    const [siteDescription, setSiteDescription] = useState('');


    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);

    useEffect(() => {
        if (mustChangePassword) {
            setStep(1);
        }
    }, [mustChangePassword]);

    if (!mustChangePassword) return null;

    const handlePasswordSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setError('');

        if (newPassword !== confirmPass) {
            setError(t('wizard.errors.passwordMismatch'));
            return;
        }

        setLoading(true);
        try {
            const res: any = await API.changePassword(currentPassword, newPassword);
            // The old token is revoked by the change; keep the session on the new one.
            if (res?.token) API.setToken(res.token);
            if (isRootAdmin) {
                setStep(2);
            } else {
                await checkAuth(); // Non-root users only need the password step
            }
        } catch (e: any) {
            setError(e.message || t('wizard.errors.changePasswordFailed'));
        } finally {
            setLoading(false);
        }
    };

    const handleIdentitySubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setLoading(true);
        try {
            const settingsToUpdate: any = {};
            if (siteName) settingsToUpdate.siteName = siteName;
            if (siteDescription) settingsToUpdate.siteDescription = siteDescription;

            if (Object.keys(settingsToUpdate).length > 0) {
                await API.updateSettings(settingsToUpdate);
            }

            await checkAuth(); // Finalize and close modal
        } catch (e: any) {
            setError(e.message || t('wizard.errors.saveSettingsFailed'));
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="modal modal-open bg-black/90 backdrop-blur-md z-[100]">
            <div className="modal-box border border-primary/20 shadow-level-1 max-w-md">

                {/* Steps Indicator removed for root admin since password is set via TUNECAMP_ADMIN_PASS */}

                {step === 1 && isRootAdmin && (
                    <>
                        <h3 className="font-bold text-2xl flex items-center gap-2 mb-2">
                            <ShieldAlert className="text-error" /> {t('wizard.secureInstanceTitle')}
                        </h3>
                        <p className="text-base-content/70 mb-4">
                            {t('wizard.envPasswordPrompt')}
                        </p>
                        <div role="alert" className="alert alert-warning alert-soft text-sm mb-6">
                            <span>
                                <code className="font-mono font-bold">TUNECAMP_ADMIN_PASS=your-strong-password</code>
                            </span>
                        </div>
                        <div className="modal-action">
                            <button type="button" className="btn btn-ghost" onClick={logout}>{t('common:logout')}</button>
                        </div>
                    </>
                )}

                {step === 1 && !isRootAdmin && (
                    <>
                        <h3 className="font-bold text-2xl flex items-center gap-2 mb-2">
                            <ShieldAlert className="text-error" /> {t('wizard.secureAccountTitle')}
                        </h3>
                        <p className="text-base-content/70 mb-6">
                            {t('wizard.tempPasswordPrompt')}
                        </p>

                        <form onSubmit={handlePasswordSubmit} className="space-y-4">
                            <div className="form-control">
                                <label className="label"><span className="label-text">{t('wizard.currentPassword')}</span></label>
                                <input
                                    type="password"
                                    className="input input-bordered w-full"
                                    value={currentPassword}
                                    onChange={e => setCurrentPassword(e.target.value)}
                                    required
                                />
                            </div>

                            <div className="form-control">
                                <label className="label"><span className="label-text">{t('wizard.newPassword')}</span></label>
                                <input
                                    type="password"
                                    className="input input-bordered w-full"
                                    value={newPassword}
                                    onChange={e => setNewPassword(e.target.value)}
                                    required
                                    minLength={6}
                                />
                            </div>

                            <div className="form-control">
                                <label className="label"><span className="label-text">{t('wizard.confirmNewPassword')}</span></label>
                                <input
                                    type="password"
                                    className="input input-bordered w-full"
                                    value={confirmPass}
                                    onChange={e => setConfirmPass(e.target.value)}
                                    required
                                />
                            </div>

                            {error && <div className="alert alert-error text-sm py-2">{error}</div>}

                            <div className="modal-action">
                                <button type="button" className="btn btn-ghost" onClick={logout}>{t('common:logout')}</button>
                                <button type="submit" className="btn btn-primary px-8" disabled={loading}>
                                    {loading ? <span className="loading loading-spinner"></span> : t('common:saveAndContinue')}
                                </button>
                            </div>
                        </form>
                    </>
                )}

                {step === 2 && (
                    <>
                        <h3 className="font-bold text-2xl flex items-center gap-2 mb-2">
                            <Music className="text-primary" /> {t('wizard.identityTitle')}
                        </h3>
                        <p className="text-base-content/70 mb-6">
                            {t('wizard.identityPrompt')}
                        </p>

                        <form onSubmit={handleIdentitySubmit} className="space-y-4">
                            <div className="form-control">
                                <label className="label"><span className="label-text font-semibold">{t('wizard.siteName')}</span></label>
                                <input
                                    type="text"
                                    className="input input-bordered w-full"
                                    value={siteName}
                                    onChange={e => setSiteName(e.target.value)}
                                    placeholder={t('wizard.siteNamePlaceholder')}
                                />
                            </div>

                            <div className="form-control">
                                <label className="label"><span className="label-text font-semibold">{t('wizard.description')}</span></label>
                                <textarea
                                    className="textarea textarea-bordered w-full h-24"
                                    value={siteDescription}
                                    onChange={e => setSiteDescription(e.target.value)}
                                    placeholder={t('wizard.descriptionPlaceholder')}
                                />
                            </div>

                            {error && <div className="alert alert-error text-sm py-2">{error}</div>}

                            <div className="modal-action flex justify-between">
                                <button type="button" className="btn btn-link" onClick={() => checkAuth()}>{t('common:skipForNow')}</button>
                                <button type="submit" className="btn btn-primary px-8" disabled={loading}>
                                    {loading ? <span className="loading loading-spinner"></span> : t('wizard.finishSetup')}
                                </button>
                            </div>
                        </form>
                    </>
                )}
            </div>
        </div>
    );
};
