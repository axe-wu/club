/** 对外统一以成员账号（account）作为 ID 展示；缺少账号时依次回退工号或六位成员 ID。 */
export function clubMemberIdentifier(user: {
  readonly account?: string | undefined;
  readonly employeeCode?: string | undefined;
  readonly memberId?: string | undefined;
}): { readonly kind: "account" | "employeeCode" | "memberId"; readonly value: string } | null {
  const account = user.account?.trim();
  if (account) return { kind: "account", value: account };
  const employeeCode = user.employeeCode?.trim();
  if (employeeCode) return { kind: "employeeCode", value: employeeCode };
  const memberId = user.memberId?.trim();
  if (memberId) return { kind: "memberId", value: memberId };
  return null;
}
