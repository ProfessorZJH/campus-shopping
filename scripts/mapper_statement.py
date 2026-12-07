"""静态契约检查使用展开后的 MyBatis 语句，保留动态分支中的所有表引用。"""
import re


def statement_sql(element, fragments, stack=()):
    parts = [element.text or '']
    for child in element:
        if child.tag == 'include':
            name = child.attrib['refid']
            if name in stack:
                raise ValueError(f'循环引用 mapper 片段 {name}')
            parts.append(statement_sql(fragments[name], fragments, (*stack, name)))
        else:
            parts.append(statement_sql(child, fragments, stack))
        parts.append(child.tail or '')
    return ' '.join(parts)


def cte_names(sql):
    return set(re.findall(r'(?:\bWITH|,)\s+([a-z]\w*)\s+AS\s*\(', sql, re.I))
