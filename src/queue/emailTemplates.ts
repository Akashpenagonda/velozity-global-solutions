export interface EmailTemplate {
  subject: string;
  body: string;
}

export type TemplateName =
  | 'USER_INVITED'
  | 'API_KEY_ROTATED'
  | 'RATE_LIMIT_WARNING';

export interface UserInvitedVars {
  userName: string;
  tenantName: string;
  inviterName: string;
  role: string;
}

export interface ApiKeyRotatedVars {
  userName: string;
  tenantName: string;
  keyPrefix: string;
  rotatedAt: string;
  graceMinutes: number;
}

export interface RateLimitWarningVars {
  tenantName: string;
  currentUsage: number;
  limit: number;
  percentage: number;
  windowSecs: number;
}

type TemplateVars = UserInvitedVars | ApiKeyRotatedVars | RateLimitWarningVars;

const templates: Record<TemplateName, (vars: TemplateVars) => EmailTemplate> = {
  USER_INVITED: (vars) => {
    const v = vars as UserInvitedVars;
    return {
      subject: `You've been invited to ${v.tenantName}`,
      body: `
Hello ${v.userName},

You have been invited to join ${v.tenantName} by ${v.inviterName} with the role of ${v.role}.

Please contact your administrator to get your API credentials.

Welcome aboard!

Best regards,
Velozity Global Solutions
      `.trim(),
    };
  },

  API_KEY_ROTATED: (vars) => {
    const v = vars as ApiKeyRotatedVars;
    return {
      subject: `[Security Alert] API Key Rotated - ${v.tenantName}`,
      body: `
Hello ${v.userName},

Your API key (prefix: ${v.keyPrefix}) for ${v.tenantName} was rotated at ${v.rotatedAt}.

Important: Your old key will remain valid for ${v.graceMinutes} minutes to allow graceful transition. After this period, the old key will be permanently deactivated.

If you did not perform this rotation, please contact your administrator immediately.

Best regards,
Velozity Security Team
      `.trim(),
    };
  },

  RATE_LIMIT_WARNING: (vars) => {
    const v = vars as RateLimitWarningVars;
    return {
      subject: `[Warning] Rate Limit at ${v.percentage}% - ${v.tenantName}`,
      body: `
Hello,

Your tenant "${v.tenantName}" is approaching its rate limit.

Current Usage: ${v.currentUsage} / ${v.limit} requests in the last ${v.windowSecs} seconds (${v.percentage}%)

If usage continues at this rate, requests will start being rejected. Please review your API usage patterns or contact support to discuss limit increases.

Best regards,
Velozity Platform Team
      `.trim(),
    };
  },
};

export function renderTemplate(
  name: TemplateName,
  vars: TemplateVars
): EmailTemplate {
  const templateFn = templates[name];
  if (!templateFn) {
    throw new Error(`Unknown email template: ${name}`);
  }
  return templateFn(vars);
}
