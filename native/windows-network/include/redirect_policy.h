#ifndef DJ_REDIRECT_POLICY_H
#define DJ_REDIRECT_POLICY_H

#include <stdint.h>
#include <wchar.h>

#define DJ_POLICY_VERSION 1

typedef struct DjRedirectPolicy {
    uint32_t version;
    uint32_t pidCount;
    const uint32_t *allowedPids;
    const wchar_t *const *allowedProcessNames;
    const wchar_t *const *excludedProcessNames;
} DjRedirectPolicy;

typedef enum DjRedirectAction {
    DJ_REDIRECT_IGNORE = 0,
    DJ_REDIRECT_LOOPBACK = 1
} DjRedirectAction;

/* Remove filters owned by this product tag. Leave every other WFP filter in place. */
int dj_policy_restore_owned(const wchar_t *ownerTag);

static int dj_policy_same(const wchar_t *left, const wchar_t *right) {
    if (!left || !right) return 0;
    while (*left && *right && *left == *right) {
        left++;
        right++;
    }
    return *left == 0 && *right == 0;
}

static int dj_policy_listed(const wchar_t *const *names, const wchar_t *name) {
    if (!names || !name) return 0;
    for (uint32_t index = 0; names[index]; index++) {
        if (dj_policy_same(names[index], name)) return 1;
    }
    return 0;
}

static DjRedirectAction dj_policy_decide(const DjRedirectPolicy *policy, uint32_t pid, const wchar_t *processName) {
    if (!policy || policy->version != DJ_POLICY_VERSION || !processName || !processName[0]) return DJ_REDIRECT_IGNORE;
    if (pid == 0 || pid == 4) return DJ_REDIRECT_IGNORE;
    if (dj_policy_same(processName, L"rekordboxAgent.exe") ||
        dj_policy_same(processName, L"chrome.exe") ||
        dj_policy_same(processName, L"msedge.exe") ||
        dj_policy_same(processName, L"svchost.exe")) {
        return DJ_REDIRECT_IGNORE;
    }
    if (dj_policy_listed(policy->excludedProcessNames, processName)) return DJ_REDIRECT_IGNORE;
    for (uint32_t index = 0; index < policy->pidCount; index++) {
        if (policy->allowedPids && policy->allowedPids[index] == pid) return DJ_REDIRECT_LOOPBACK;
    }
    if (dj_policy_listed(policy->allowedProcessNames, processName)) return DJ_REDIRECT_LOOPBACK;
    return DJ_REDIRECT_IGNORE;
}

#endif
