export type Locale = 'en' | 'bn';

export interface UiDictionary {
  commandCenter: string;
  killSwitch: string;
  killSwitchOn: string;
  replay: string;
  incidents: string;
  stageFlow: string;
  causalGraph: string;
  indicators: string;
  aiInsight: string;
  planAndSafety: string;
  verifyAndClose: string;
  lifecycle: string;
  history: string;
  trajectory: string;
  sloLab: string;
  platformHealth: string;
  approve: string;
  editPlan: string;
  reject: string;
  verify: string;
  closeIncident: string;
  explainThis: string;
  degradedReadOnly: string;
  aiUnavailable: string;
  causeRemoved: string;
  symptomResolved: string;
}

export const DICTIONARY: Record<Locale, UiDictionary> = {
  en: {
    commandCenter: 'Command Center',
    killSwitch: 'Kill Switch',
    killSwitchOn: 'KILL SWITCH ON (L0)',
    replay: 'Replay',
    incidents: 'Incidents',
    stageFlow: 'Pipeline Flow',
    causalGraph: 'Causal Graph',
    indicators: 'SLO Indicators',
    aiInsight: 'AI Insight',
    planAndSafety: 'Plan & Safety Gate',
    verifyAndClose: 'Verify & Close',
    lifecycle: 'Lifecycle State',
    history: 'Decision History',
    trajectory: 'Agent Trajectory',
    sloLab: 'SLO Lab',
    platformHealth: 'Platform Health',
    approve: 'Approve Plan',
    editPlan: 'Edit Plan',
    reject: 'Reject',
    verify: 'Verify Recovery',
    closeIncident: 'Close Incident',
    explainThis: 'Explain this',
    degradedReadOnly: 'Read-Only Degraded Mode — Action execution refused',
    aiUnavailable: 'AI unavailable — manual review',
    causeRemoved: 'Cause removed',
    symptomResolved: 'Symptom resolved',
  },
  bn: {
    commandCenter: 'কমান্ড সেন্টার',
    killSwitch: 'কিল সুইচ',
    killSwitchOn: 'কিল সুইচ চালু (L0)',
    replay: 'রিপ্লে',
    incidents: 'ইনসিডেন্ট',
    stageFlow: 'পাইপলাইন ফ্লো',
    causalGraph: 'কজাল গ্রাফ',
    indicators: 'SLO সূচক',
    aiInsight: 'AI বিশ্লেষণ',
    planAndSafety: 'প্ল্যান ও সেফটি গেট',
    verifyAndClose: 'যাচাই ও ক্লোজ',
    lifecycle: 'লাইফসাইকেল স্টেট',
    history: 'সিদ্ধান্তের ইতিহাস',
    trajectory: 'এজেন্ট ট্র্যাজেক্টরি',
    sloLab: 'SLO ল্যাব',
    platformHealth: 'প্ল্যাটফর্ম স্বাস্থ্য',
    approve: 'অনুমোদন দিন',
    editPlan: 'প্ল্যান এডিট',
    reject: 'বাতিল করুন',
    verify: 'রিকভারি যাচাই',
    closeIncident: 'ইনসিডেন্ট ক্লোজ',
    explainThis: 'ব্যাখ্যা করুন',
    degradedReadOnly: 'রিড-অনলি ডিগ্রেডেড মোড — অ্যাকশন বন্ধ',
    aiUnavailable: 'AI অনুপলব্ধ — ম্যানুয়াল রিভিউ',
    causeRemoved: 'মূল কারণ দূর হয়েছে',
    symptomResolved: 'উপসর্গ সমাধান হয়েছে',
  },
};
