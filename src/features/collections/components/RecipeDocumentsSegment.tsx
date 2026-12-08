import { Feather } from '@expo/vector-icons'
import { router } from 'expo-router'
import React, { useMemo, useState } from 'react'
import { ActivityIndicator, Alert, FlatList, Pressable, ScrollView, Text, View } from 'react-native'

import { formatRelativeDay } from '@/features/home/utils/homeFormatters'
import { useDeleteRecipeDocument, useRecipeDocuments } from '@/features/recipes/hooks/useRecipeDocuments'
import { getSafeReturnTo } from '@/lib/navigation'
import { getUserFacingErrorMessage } from '@/lib/userFacingError'
import { useTranslation } from '@/localization'
import { createThemedStyles } from '@/styles/createStyles'
import { theme } from '@/styles/theme'

export default function RecipeDocumentsSegment({
  bottomPadding,
  mode = 'auth',
  sortBy = 'recent',
}: {
  bottomPadding: number
  mode?: 'auth' | 'public'
  sortBy?: 'recent' | 'largest' | 'oldest'
}) {
  const { t } = useTranslation()
  const isPublic = mode === 'public'
  const createPath = isPublic ? '/(public)/recipes/create' : '/(auth)/recipes/create'
  const documentDetailPath = isPublic ? '/(public)/recipes/documents/[id]' : '/(auth)/recipes/documents/[id]'
  const docsQuery = useRecipeDocuments(mode)
  const deleteDocumentMutation = useDeleteRecipeDocument(mode)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [isBulkDeleting, setIsBulkDeleting] = useState(false)
  const [isRetryingRetrieval, setIsRetryingRetrieval] = useState(false)
  const availabilityNotice = docsQuery.availabilityNotice
  const retryRetrieval = () => {
    setIsRetryingRetrieval(true)
    void docsQuery.retryRetrieval()
      // Failed retrieval leaves the availability notice and saved files visible.
      .catch(() => undefined)
      .finally(() => setIsRetryingRetrieval(false))
  }
  const retryButton = docsQuery.canRetryRetrieval ? (
    <Pressable
      onPress={retryRetrieval}
      disabled={isRetryingRetrieval || docsQuery.isFetching}
      accessibilityRole="button"
      style={[styles.retryButton, (isRetryingRetrieval || docsQuery.isFetching) && styles.retryButtonDisabled]}
    >
      <Text style={styles.retryText}>
        {t(isRetryingRetrieval ? 'collections.documentsSegment.retrieving' : 'collections.documentsSegment.retryRetrieval')}
      </Text>
    </Pressable>
  ) : null
  const returnTo = getSafeReturnTo(
    mode === 'public'
        ? '/(public)/(tabs)/collections?segment=recipes&recipesSegment=documents'
        : '/(auth)/(tabs)/collections?segment=recipes&recipesSegment=documents'
  )
  const returnToParam = typeof returnTo === 'string' ? returnTo : undefined

  const data = useMemo(
    () =>
      (docsQuery.data ?? []).map((doc) => ({
        id: doc.id,
        title: doc.title?.trim() || t('collections.documentsSegment.fallbackTitle'),
        createdAt: doc.createdAt,
        relativeDate: formatRelativeDay(doc.createdAt),
        fileSize: doc.fileSize,
      })),
    [docsQuery.data, t]
  )
  const sortedData = useMemo(() => {
    const next = [...data]
    if (sortBy === 'largest') {
      next.sort((a, b) => b.fileSize - a.fileSize)
      return next
    }
    if (sortBy === 'oldest') {
      next.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
      return next
    }
    next.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    return next
  }, [data, sortBy])
  const isSelectionMode = selectedIds.length > 0

  const toggleSelection = (id: string) => {
    if (isBulkDeleting) return
    setSelectedIds((current) =>
      current.includes(id) ? current.filter((selectedId) => selectedId !== id) : [...current, id]
    )
  }

  const handleDeleteSelected = () => {
    if (selectedIds.length === 0 || isBulkDeleting) return

    const count = selectedIds.length
    Alert.alert(
      count === 1
        ? t('recipes.importsManage.deleteOneTitle')
        : t('recipes.importsManage.deleteManyTitle', { count }),
      count === 1
        ? t('recipes.importsManage.deleteOneBody')
        : t('recipes.importsManage.deleteManyBody', { count }),
      [
        { text: t('recipes.importsManage.cancel'), style: 'cancel' },
        {
          text: count === 1
            ? t('recipes.importsManage.deleteOneCta')
            : t('recipes.importsManage.deleteManyCta', { count }),
          style: 'destructive',
          onPress: async () => {
            const idsToDelete = [...selectedIds]
            setIsBulkDeleting(true)
            try {
              const results = await Promise.allSettled(
                idsToDelete.map((id) => deleteDocumentMutation.mutateAsync(id))
              )
              const failedIds = results
                .map((result, index) => ({ result, id: idsToDelete[index] }))
                .filter((entry) => entry.result.status === 'rejected')
                .map((entry) => entry.id)

              setSelectedIds(failedIds)
              if (failedIds.length > 0) {
                Alert.alert(
                  t('recipes.importsManage.someFailedTitle'),
                  t('recipes.importsManage.someFailedBody', {
                    deleted: idsToDelete.length - failedIds.length,
                    failed: failedIds.length,
                  })
                )
              }
            } finally {
              setIsBulkDeleting(false)
            }
          },
        },
      ]
    )
  }

  const content = (
    <>
      <Text style={styles.helper}>{t('collections.documentsSegment.helper')}</Text>

      {!docsQuery.isLoading && availabilityNotice && !(docsQuery.isError && data.length === 0) ? (
        <View style={styles.availabilityNotice} accessibilityLiveRegion="polite">
          <Feather
            name={availabilityNotice === 'offline' ? 'wifi-off' : availabilityNotice === 'not-downloaded' ? 'download-cloud' : 'alert-circle'}
            size={20}
            color={theme.colors.mutedForeground}
            accessible={false}
          />
          <View style={styles.noticeContent}>
            <Text style={styles.noticeTitle}>
              {t(`collections.documentsSegment.availability.${availabilityNotice}.title`)}
            </Text>
            <Text style={styles.noticeBody}>
              {t(`collections.documentsSegment.availability.${availabilityNotice}.body`)}
            </Text>
            {retryButton}
          </View>
        </View>
      ) : null}

      {isSelectionMode ? (
        <View style={styles.selectionBar}>
          <Text style={styles.selectionText}>
            {selectedIds.length === 1
              ? t('recipes.importsManage.selectedOne')
              : t('recipes.importsManage.selectedMany', { count: selectedIds.length })}
          </Text>
          <Pressable
            onPress={() => setSelectedIds([])}
            disabled={isBulkDeleting}
            accessibilityRole="button"
            accessibilityLabel={t('recipes.importsManage.cancelSelectionA11y')}
            style={styles.selectionAction}
          >
            <Text style={styles.selectionActionText}>{t('recipes.importsManage.cancel')}</Text>
          </Pressable>
          <Pressable
            onPress={handleDeleteSelected}
            disabled={isBulkDeleting}
            accessibilityRole="button"
            accessibilityLabel={t('recipes.importsManage.deleteSelectedA11y', { count: selectedIds.length })}
            style={[styles.selectionAction, styles.deleteAction, isBulkDeleting && styles.deleteActionDisabled]}
          >
            <Feather name="trash-2" size={16} color={theme.colors.destructiveForeground} />
            <Text style={styles.deleteActionText}>{t('recipes.importsManage.deleteSelected', { count: selectedIds.length })}</Text>
          </Pressable>
        </View>
      ) : null}

      {docsQuery.isLoading ? (
        <View style={styles.loadingState}>
          <ActivityIndicator size="small" color={styles.loadingText.color} />
          <Text style={styles.loadingText}>{t('collections.documentsSegment.loading')}</Text>
        </View>
      ) : docsQuery.isError && data.length === 0 ? (
        <View style={styles.emptyState}>
          <View style={styles.emptyIcon}>
            <Feather name="alert-circle" size={22} color={theme.colors.mutedForeground} />
          </View>
          <Text style={styles.emptyTitle}>{t('collections.documentsSegment.loadFailedTitle')}</Text>
          <Text style={styles.emptyBody}>
            {getUserFacingErrorMessage(docsQuery.error, t('collections.documentsSegment.loadFailedBody'))}
          </Text>
          {retryButton}
        </View>
      ) : data.length === 0 && availabilityNotice ? null : data.length === 0 ? (
        <View style={styles.emptyState}>
          <View style={styles.emptyIcon}>
            <Feather name="file-text" size={22} color={theme.colors.mutedForeground} />
          </View>
          <Text style={styles.emptyTitle}>{t('collections.documentsSegment.emptyTitle')}</Text>
          <Text style={styles.emptyBody}>{t('collections.documentsSegment.emptyBody')}</Text>
          <Pressable
            onPress={() =>
              router.push({
                pathname: createPath,
                params: { entry: 'pdf', returnTo: returnToParam },
              })
            }
            style={styles.emptyCta}
            accessibilityRole="button"
            accessibilityLabel={t('collections.documentsSegment.importA11y')}
          >
            <Feather name="upload" size={18} color={theme.colors.primaryForeground} />
            <Text style={styles.emptyCtaText}>{t('collections.documentsSegment.import')}</Text>
          </Pressable>
        </View>
      ) : (
        <FlatList
          data={sortedData}
          keyExtractor={(item) => item.id}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={[styles.listContent, { paddingBottom: bottomPadding }]}
          onEndReached={() => {
            if (docsQuery.hasNextPage && !docsQuery.isFetchingNextPage) {
              void docsQuery.fetchNextPage()
            }
          }}
          onEndReachedThreshold={0.4}
          ItemSeparatorComponent={() => <View style={{ height: theme.spacing.md }} />}
          renderItem={({ item }) => (
            <Pressable
              onPress={() => {
                if (isSelectionMode) {
                  toggleSelection(item.id)
                  return
                }
                router.push({
                  pathname: documentDetailPath,
                  params: { id: item.id, returnTo: returnToParam },
                })
              }}
              onLongPress={() => toggleSelection(item.id)}
              disabled={isBulkDeleting}
              style={[styles.row, selectedIds.includes(item.id) && styles.rowSelected]}
              accessibilityRole="button"
              accessibilityLabel={
                isSelectionMode
                  ? t('recipes.importsManage.selectItemA11y', { title: item.title })
                  : t('collections.documentsSegment.openA11y', { title: item.title })
              }
            >
              <View style={styles.iconWrap}>
                <Feather name="file-text" size={18} color={theme.colors.mutedForeground} />
              </View>

              <View style={styles.rowText}>
                <Text style={styles.rowTitle} numberOfLines={1}>
                  {item.title}
                </Text>
                <Text style={styles.rowDate}>{item.relativeDate}</Text>
              </View>
              {selectedIds.includes(item.id) ? (
                <Feather name="check-circle" size={20} color={theme.colors.primary} />
              ) : null}
            </Pressable>
          )}
          ListFooterComponent={
            <View>
              {docsQuery.isFetchingNextPage ? (
                <View style={styles.loadingMoreState}>
                  <ActivityIndicator size="small" color={styles.loadingText.color} />
                  <Text style={styles.loadingText}>{t('collections.documentsSegment.loadingMore')}</Text>
                </View>
              ) : null}
              <Pressable
                onPress={() =>
                  router.push({
                    pathname: createPath,
                    params: { entry: 'pdf', returnTo: returnToParam },
                  })
                }
                style={styles.newItem}
                accessibilityRole="button"
                accessibilityLabel={t('collections.documentsSegment.importA11y')}
              >
                <Feather name="upload" size={18} color={theme.colors.mutedForeground} />
                <Text style={styles.newItemText}>{t('collections.documentsSegment.import')}</Text>
              </Pressable>
            </View>
          }
        />
      )}
    </>
  )

  // The helper, availability message and empty-state action all need to move
  // together when display scaling or larger text makes them taller than the
  // available viewport. Reserve the same tab-bar space as the populated list.
  if (data.length === 0) {
    return (
      <ScrollView
        testID="imports-empty-scroll"
        style={styles.wrap}
        contentContainerStyle={[styles.emptyScrollContent, { paddingBottom: bottomPadding }]}
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
      >
        {content}
      </ScrollView>
    )
  }

  return <View style={styles.wrap}>{content}</View>
}

const styles = createThemedStyles((theme) => ({
  wrap: { flex: 1, minHeight: 0 },
  emptyScrollContent: { flexGrow: 1 },

  helper: {
    marginTop: theme.spacing.lg,
    marginBottom: theme.spacing.lg,
    ...theme.textVariants.body,
    color: theme.colors.mutedForeground,
    maxWidth: 320,
  },
  availabilityNotice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing.sm,
    padding: theme.spacing.md,
    marginBottom: theme.spacing.lg,
    borderRadius: theme.radii.lg,
    backgroundColor: theme.colors.secondary,
  },
  noticeContent: { flex: 1, gap: theme.spacing.xs },
  noticeTitle: { ...theme.textVariants.label, color: theme.colors.foreground },
  noticeBody: { ...theme.textVariants.body, color: theme.colors.mutedForeground },
  retryButton: {
    alignSelf: 'flex-start',
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: theme.spacing.sm,
  },
  retryButtonDisabled: { opacity: 0.6 },
  retryText: { ...theme.textVariants.label, color: theme.colors.primary },
  selectionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing.sm,
    marginBottom: theme.spacing.lg,
    padding: theme.spacing.sm,
    borderRadius: theme.radii.lg,
    backgroundColor: theme.colors.secondary,
  },
  selectionText: {
    flex: 1,
    ...theme.textVariants.label,
    color: theme.colors.foreground,
  },
  selectionAction: {
    minHeight: 36,
    justifyContent: 'center',
    paddingHorizontal: theme.spacing.sm,
  },
  selectionActionText: {
    ...theme.textVariants.label,
    color: theme.colors.foreground,
  },
  deleteAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing.xs,
    borderRadius: theme.radii.md,
    backgroundColor: theme.colors.destructive,
  },
  deleteActionDisabled: { opacity: 0.6 },
  deleteActionText: {
    ...theme.textVariants.label,
    color: theme.colors.destructiveForeground,
  },

  listContent: { paddingTop: 0 },
  loadingState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: theme.spacing.sm,
    paddingVertical: theme.spacing.lg,
  },
  loadingMoreState: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: theme.spacing.sm,
    paddingTop: theme.spacing.lg,
  },
  loadingText: {
    ...theme.textVariants.label,
    color: theme.colors.mutedForeground,
  },
  emptyState: {
    marginTop: theme.spacing.xl,
    alignItems: 'center',
    gap: theme.spacing.sm,
    paddingHorizontal: theme.spacing.lg,
  },
  emptyIcon: {
    width: 56,
    height: 56,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.secondary,
  },
  emptyTitle: {
    ...theme.textVariants.subtitle,
    color: theme.colors.foreground,
    textAlign: 'center',
  },
  emptyBody: {
    ...theme.textVariants.body,
    color: theme.colors.mutedForeground,
    textAlign: 'center',
    maxWidth: 280,
  },
  emptyCta: {
    marginTop: theme.spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing.sm,
    paddingVertical: theme.spacing.sm,
    paddingHorizontal: theme.spacing.lg,
    borderRadius: theme.radii.lg,
    backgroundColor: theme.colors.primary,
    maxWidth: '100%',
  },
  emptyCtaText: {
    ...theme.textVariants.label,
    color: theme.colors.primaryForeground,
    flexShrink: 1,
    textAlign: 'center',
  },

  row: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: theme.colors.card,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.radii.lg,
    padding: theme.spacing.lg,
    ...theme.shadows.soft,
  },
  rowSelected: {
    borderColor: theme.colors.primary,
    backgroundColor: theme.colors.secondary,
  },

  iconWrap: {
    width: 44,
    height: 44,
    borderRadius: 999,
    backgroundColor: theme.colors.secondary,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: theme.spacing.md,
  },

  rowText: { flex: 1 },

  rowTitle: {
    ...theme.textVariants.subtitle,
    color: theme.colors.foreground,
  },

  rowDate: {
    marginTop: theme.spacing.xxs,
    ...theme.textVariants.caption,
    color: theme.colors.mutedForeground,
  },

  newItem: {
    marginTop: theme.spacing.lg,
    height: 64,
    borderRadius: theme.radii.lg,
    borderWidth: 2,
    borderStyle: 'dashed',
    borderColor: theme.colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: theme.spacing.sm,
    backgroundColor: theme.colors.background,
  },

  newItemText: {
    ...theme.textVariants.label,
    color: theme.colors.mutedForeground,
  },
}))
