import { HiOutlineCog6Tooth, HiOutlineRss, HiOutlineServerStack, HiOutlineSignal, HiOutlineUserCircle } from 'react-icons/hi2';
import { describe, expect, it } from 'vitest';
import { getSearchableNavItems, getVisibleMobileNavItems, getVisibleNavSections, navSections } from './navConfig';

describe('navConfig', () => {
    it('folds dashboard into manage and keeps audit under manage for admins', () => {
        const sections = getVisibleNavSections({
            isAdmin: true,
            isGlobalView: true,
            locale: 'zh-CN',
        });

        expect(sections.map((section) => section.title)).toEqual(['管理', '运维', '系统']);
        expect(sections[0].items.map((item) => item.path)).toEqual(['/', '/inbounds', '/clients', '/audit', '/subscriptions']);
        expect(sections[1].items.map((item) => item.path)).toEqual(['/logs', '/tools', '/xray']);
        expect(sections[2].items.map((item) => item.path)).toEqual(['/settings', '/servers']);
    });

    it('shows subscriptions, downloads, and account for regular users in the expected order', () => {
        const sections = getVisibleNavSections({
            isAdmin: false,
            isGlobalView: false,
            locale: 'zh-CN',
        });

        expect(sections.map((section) => section.title)).toEqual(['我的服务']);
        expect(sections[0].items.map((item) => item.path)).toEqual(['/subscriptions', '/downloads', '/account']);
    });

    it('keeps node capabilities out of the top-level nav and uses distinct system icons', () => {
        const items = navSections.flatMap((section) => section.items);

        expect(items.find((item) => item.path === '/inbounds')?.icon).toBe(HiOutlineSignal);
        expect(items.find((item) => item.path === '/capabilities')).toBeUndefined();
        expect(items.find((item) => item.path === '/settings')?.icon).toBe(HiOutlineCog6Tooth);
        expect(items.find((item) => item.path === '/servers')?.icon).toBe(HiOutlineServerStack);
    });

    it('uses distinct icons for account and subscriptions', () => {
        const items = navSections.flatMap((section) => section.items);

        expect(items.find((item) => item.path === '/account')?.icon).toBe(HiOutlineUserCircle);
        expect(items.find((item) => item.path === '/subscriptions')?.icon).toBe(HiOutlineRss);
    });

    it('shows admin mobile nav in sidebar order without servers or settings', () => {
        const items = getVisibleMobileNavItems({
            isAdmin: true,
            isGlobalView: true,
            locale: 'zh-CN',
        });

        expect(items.map((item) => item.path)).toEqual(['/', '/inbounds', '/clients', '/audit']);
    });

    it('hides /settings and /xray from operator in visible and searchable nav', () => {
        const sections = getVisibleNavSections({
            isAdmin: false,
            role: 'operator',
            isGlobalView: true,
            locale: 'zh-CN',
        });

        expect(sections.map((section) => section.title)).toEqual(['管理', '运维', '系统']);
        expect(sections[0].items.map((item) => item.path)).toEqual(['/', '/inbounds', '/clients', '/audit', '/subscriptions']);
        expect(sections[1].items.map((item) => item.path)).toEqual(['/logs', '/tools']);
        expect(sections[2].items.map((item) => item.path)).toEqual(['/servers']);

        const searchablePaths = getSearchableNavItems({
            isAdmin: false,
            role: 'operator',
            isGlobalView: true,
            locale: 'zh-CN',
        }).map((item) => item.path);
        expect(searchablePaths).not.toContain('/settings');
        expect(searchablePaths).not.toContain('/xray');
        expect(searchablePaths).toContain('/servers');
    });

    it('hides /settings and /xray from auditor and legacy viewer in visible and searchable nav', () => {
        for (const role of ['auditor', 'viewer']) {
            const sections = getVisibleNavSections({
                isAdmin: false,
                role,
                isGlobalView: true,
                locale: 'zh-CN',
            });

            expect(sections[1].items.map((item) => item.path)).toEqual(['/logs', '/tools']);
            expect(sections[2].items.map((item) => item.path)).toEqual(['/servers']);

            const searchablePaths = getSearchableNavItems({
                isAdmin: false,
                role,
                isGlobalView: true,
                locale: 'zh-CN',
            }).map((item) => item.path);
            expect(searchablePaths).not.toContain('/settings');
            expect(searchablePaths).not.toContain('/xray');
            expect(searchablePaths).toContain('/audit');
        }
    });
});
