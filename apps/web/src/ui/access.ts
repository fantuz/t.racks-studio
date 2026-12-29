/** Pure access presentation rules, kept separate so immutable mode is regression-tested without DOM. */
export function topAccessUi(globalReadOnly: boolean, deviceReadOnly: boolean): {
  badge: 'bridge' | 'device' | null;
  allowRoleChange: boolean;
} {
  return {
    badge: globalReadOnly ? 'bridge' : deviceReadOnly ? 'device' : null,
    allowRoleChange: !globalReadOnly,
  };
}

export function remoteAccessUi(globalReadOnly: boolean, operate: boolean, pinRequired: boolean): {
  showRoleButton: boolean;
  message: 'immutable' | 'pin' | null;
} {
  return {
    showRoleButton: !globalReadOnly && (!operate || pinRequired),
    message: globalReadOnly ? 'immutable' : !operate ? 'pin' : null,
  };
}
