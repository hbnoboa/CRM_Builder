import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:crm_mobile/core/permissions/permission_provider.dart';
import 'package:crm_mobile/core/theme/app_colors.dart';
import 'package:crm_mobile/core/theme/app_colors_extension.dart';
import 'package:crm_mobile/core/theme/app_typography.dart';
import 'package:crm_mobile/shared/utils/formatters.dart';

/// Card displaying a summary of an entity data record.
/// Shows the first 4 fields as preview with type-aware formatting.
class DataCard extends StatelessWidget {
  const DataCard({
    super.key,
    required this.record,
    required this.fields,
    this.onTap,
    this.visibleFieldSlugs,
    this.columnOrder,
  });

  final Map<String, dynamic> record;
  final List<dynamic> fields;
  final VoidCallback? onTap;
  final AllowedFields? visibleFieldSlugs;
  final List<String>? columnOrder;

  /// Returns fields ordered by columnConfig (if set), filtering hidden/sub-entity.
  List<Map<String, dynamic>> _getOrderedFields() {
    final allFields = fields
        .cast<Map<String, dynamic>>()
        .where((f) {
          final type = (f['type'] as String? ?? 'text').toUpperCase().replaceAll('-', '_');
          if (type == 'SUB_ENTITY' || type == 'HIDDEN' || type == 'IMAGE') return false;
          final slug = f['slug'] as String? ?? '';
          if (visibleFieldSlugs != null && !visibleFieldSlugs!.contains(slug)) return false;
          return true;
        })
        .toList();

    if (columnOrder == null || columnOrder!.isEmpty) return allFields;

    // Build slug→field map for fast lookup
    final fieldMap = <String, Map<String, dynamic>>{};
    for (final f in allFields) {
      fieldMap[f['slug'] as String? ?? ''] = f;
    }

    // Return fields in columnConfig order (only those that exist and are visible)
    return columnOrder!
        .where((slug) => fieldMap.containsKey(slug))
        .map((slug) => fieldMap[slug]!)
        .toList();
  }

  @override
  Widget build(BuildContext context) {
    Map<String, dynamic> data = {};
    try {
      data = jsonDecode(record['data'] as String? ?? '{}');
    } catch (_) {}

    final orderedFields = _getOrderedFields();

    // Collect up to 3 fields with values
    final displayFields = <({String name, String value, String type})>[];
    for (int i = 0; i < orderedFields.length && displayFields.length < 3; i++) {
      final field = orderedFields[i];
      final slug = field['slug'] as String? ?? '';
      final value = data[slug];
      if (value == null || value.toString().isEmpty) continue;

      final type = (field['type'] as String? ?? 'text').toUpperCase();
      displayFields.add((
        name: field['name'] as String? ?? slug,
        value: _formatValue(value, type),
        type: type,
      ),);
    }

    // First field is the title
    final title = displayFields.isNotEmpty ? displayFields[0].value : 'Registro';

    // Remaining fields shown as chips
    final detailFields = displayFields.length > 1
        ? displayFields.sublist(1)
        : <({String name, String value, String type})>[];

    return Card(
      margin: const EdgeInsets.only(bottom: 6),
      elevation: 0,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(AppColors.radius),
        side: BorderSide(color: context.colors.border.withValues(alpha: 0.5)),
      ),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(AppColors.radius),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          child: Row(
            children: [
              // Content
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    // Title (ficha em andamento leva a etiqueta)
                    Row(
                      children: [
                        Flexible(
                          child: Text(
                            title,
                            style: AppTypography.labelMedium.copyWith(
                              fontWeight: FontWeight.w600,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                        if (data['_draft'] == true) ...[
                          const SizedBox(width: 6),
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                            decoration: BoxDecoration(
                              border: Border.all(color: Colors.amber.shade600),
                              borderRadius: BorderRadius.circular(4),
                            ),
                            child: Text(
                              'Em andamento',
                              style: AppTypography.caption.copyWith(color: Colors.amber.shade800, fontSize: 10),
                            ),
                          ),
                        ],
                      ],
                    ),
                    if (detailFields.isNotEmpty) ...[
                      const SizedBox(height: 4),
                      // Detail fields in horizontal wrap
                      Wrap(
                        spacing: 8,
                        runSpacing: 4,
                        children: detailFields.map((f) => _buildFieldChip(context, f.name, f.value, f.type)).toList(),
                      ),
                    ],
                  ],
                ),
              ),
              Icon(Icons.chevron_right, size: 18, color: context.colors.mutedForeground),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildFieldChip(BuildContext context, String name, String value, String type) {
    // Special styling for boolean fields
    if (type == 'BOOLEAN') {
      final isTrue = value == 'Sim';
      return Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(
            isTrue ? Icons.check_circle : Icons.cancel,
            size: 12,
            color: isTrue ? context.colors.success : context.colors.mutedForeground,
          ),
          const SizedBox(width: 3),
          Text(
            name,
            style: AppTypography.caption.copyWith(
              color: context.colors.mutedForeground,
              fontSize: 11,
            ),
          ),
        ],
      );
    }

    return Text(
      '$name: $value',
      style: AppTypography.caption.copyWith(
        color: context.colors.mutedForeground,
        fontSize: 11,
      ),
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
    );
  }

  String _formatValue(dynamic value, String type) {
    if (value == null) return '-';

    // Handle objects with label/value (relation, select, api-select)
    if (value is Map<String, dynamic>) {
      if (value.containsKey('label')) {
        return value['label']?.toString() ?? '-';
      }
      if (value.containsKey('value')) {
        return value['value']?.toString() ?? '-';
      }
      return '-';
    }

    // Handle arrays (multiselect, multiple relations)
    if (value is List) {
      if (value.isEmpty) return '-';
      return value.map((item) {
        if (item is Map<String, dynamic>) {
          return item['label']?.toString() ?? item['value']?.toString() ?? '';
        }
        return item.toString();
      }).where((s) => s.isNotEmpty).join(', ');
    }

    switch (type) {
      case 'DATE':
        return Formatters.date(value.toString());
      case 'DATETIME':
        return Formatters.dateTime(value.toString());
      case 'CURRENCY':
        final num? numVal = num.tryParse(value.toString());
        return numVal != null ? Formatters.currency(numVal) : value.toString();
      case 'PERCENTAGE':
        return '$value%';
      case 'BOOLEAN':
        return (value == true || value == 'true') ? 'Sim' : 'Nao';
      case 'RATING':
        final n = (num.tryParse(value.toString()) ?? 0).toInt();
        return '${'★' * n}${'☆' * (5 - n)}';
      case 'PASSWORD':
        return '••••••••';
      default:
        return value.toString();
    }
  }
}
