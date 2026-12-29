package org.opensearch.migrations.commands;

import java.util.ArrayList;
import java.util.List;

import org.opensearch.migrations.cli.Clusters;
import org.opensearch.migrations.cli.Format;
import org.opensearch.migrations.cli.Items;
import org.opensearch.migrations.cli.Transformers;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import org.apache.logging.log4j.util.Strings;

/** All shared cli result information */
public interface MigrationItemResult extends Result {
    Clusters getClusters();
    Items getItems();
    Transformers getTransformations();
    /** Problems the user should know about that don't stop the migration or affect the exit code. */
    List<String> getWarnings();

    default List<String> collectErrors() {
        var errors = new ArrayList<String>();
        if (getClusters() == null || getClusters().getSource() == null) {
            errors.add("No source was defined");
        }
        if (getClusters() == null || getClusters().getTarget() == null) {
            errors.add("No target was defined");
        }

        if (getItems() != null) {
            errors.addAll(getItems().getAllErrors());
        }
        return errors;
    }

    default String asCliOutput() {
        var sb = new StringBuilder();
        if (getClusters() != null) {
            sb.append(getClusters().asCliOutput() + System.lineSeparator());
        }
        if (getItems() != null) {
            sb.append(getItems().asCliOutput() + System.lineSeparator());
        }
        if (getTransformations() != null) {
            sb.append(getTransformations().asCliOutput()).append(System.lineSeparator());
        }
        if (!getWarnings().isEmpty()) {
            sb.append("Warnings:" + System.lineSeparator());
            getWarnings().forEach(warning -> sb.append(Format.indentToLevel(1) + warning + System.lineSeparator()));
            sb.append(System.lineSeparator());
        }
        sb.append("Results:" + System.lineSeparator());
        var innerErrors = collectErrors();
        if (Strings.isNotBlank(getErrorMessage()) || !innerErrors.isEmpty()) {
            sb.append(Format.indentToLevel(1) + "Issue(s) detected" + System.lineSeparator());
            sb.append("Issues:" + System.lineSeparator());
            if (Strings.isNotBlank(getErrorMessage())) {
                sb.append(Format.indentToLevel(1) + getErrorMessage() + System.lineSeparator());
            }
            if (!innerErrors.isEmpty()) {
                innerErrors.forEach(err -> sb.append(Format.indentToLevel(1) + err + System.lineSeparator()));
            }
        } else {
            sb.append(Format.indentToLevel(1) + getExitCode() + " issue(s) detected" + System.lineSeparator());
        }
        return sb.toString();
    }
    
    @Override
    default JsonNode asJsonOutput() {
        var root = JsonNodeFactory.instance.objectNode();

        if (getClusters() != null) {
            root.set("clusters", getClusters().asJsonOutput());
        }

        if (getItems() != null) {
            root.set("items", getItems().asJsonOutput());
        }

        if (getTransformations() != null) {
            root.set("transformations", getTransformations().asJsonOutput());
        }

        if (!getWarnings().isEmpty()) {
            var warningsArray = root.putArray("warnings");
            getWarnings().forEach(warningsArray::add);
        }

        var errors = collectErrors();
        var errorsArray = root.putArray("errors");
        for (var err : errors) {
            errorsArray.add(err);
        }

        int exitCode = getExitCode();
        root.put("errorCode", exitCode);
        if (Strings.isNotBlank(getErrorMessage())) {
            String errorMessage = getErrorMessage();
            root.put("errorMessage", errorMessage);
        }

        return root;
    }
}
